// 로그인 세션: 접근 토큰은 메모리에만, 갱신 토큰은 쿠키(PC 브라우저) 또는 `RefreshTokenStore`(껍데기)에 둡니다.
import { ApiError, type CareApi, type LoginResponse, type SessionPort, type TokenDelivery } from "../api/index.js";
import { createBrowserCrossTabRefresh, type CrossTabRefresh, type SharedRefresh } from "./crossTabRefresh.js";
import type { RefreshTokenStore } from "./refreshTokenStore.js";

export interface SessionManagerOptions {
  delivery: TokenDelivery;
  refreshTokenStore: RefreshTokenStore;
  /** 탭 사이 갱신 조정. 없으면 브라우저의 Web Locks·BroadcastChannel을 씁니다(없는 환경은 탭 안 규칙만). */
  crossTab?: CrossTabRefresh;
}

/** `setTimeout`이 받는 가장 긴 시간(약 24.8일). 접근 토큰은 이보다 훨씬 짧지만 넘치면 바로 돌아 버리므로 막아 둡니다. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export class SessionManager implements SessionPort {
  private accessToken: string | null = null;
  private api: CareApi | null = null;
  private inflight: Promise<boolean> | null = null;
  private readonly lostListeners = new Set<() => void>();
  private readonly tokenListeners = new Set<() => void>();
  /** 접근 토큰이 끝나는 시각(밀리초). 서버가 알려 준 `accessTokenExpiresAt`이고, 기기 시계로 만료를 판단하는 것은 이 예약뿐입니다. */
  private expiresAtMs: number | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly crossTab: CrossTabRefresh;

  constructor(private readonly options: SessionManagerOptions) {
    this.crossTab = options.crossTab ?? createBrowserCrossTabRefresh();
  }

  /** `createCareApi`가 이 객체를 먼저 받아야 하므로 API는 나중에 이어 줍니다. */
  attach(api: CareApi): void {
    this.api = api;
  }

  get delivery(): TokenDelivery {
    return this.options.delivery;
  }

  getAccessToken(): string | null {
    return this.accessToken;
  }

  /** 갱신까지 실패해 로그인이 풀렸을 때 불립니다. 부른 쪽을 지우는 함수를 돌려줍니다. */
  onSessionLost(listener: () => void): () => void {
    this.lostListeners.add(listener);
    return () => this.lostListeners.delete(listener);
  }

  /** 접근 토큰이 새로 생겼을 때(로그인, 갱신) 불립니다. 실시간 연결이 새 토큰으로 다시 인증하는 데 씁니다. */
  onAccessTokenChange(listener: () => void): () => void {
    this.tokenListeners.add(listener);
    return () => this.tokenListeners.delete(listener);
  }

  private setAccessToken(token: string | null, expiresAt: string | null = null): void {
    this.accessToken = token;
    this.cancelScheduledRefresh();
    if (token) {
      this.scheduleRefresh(expiresAt);
      this.tokenListeners.forEach((l) => l());
    }
  }

  /**
   * 접근 토큰이 끝나는 시각에 API 호출 없이도 갱신합니다(명세 06장 5: 만료 전에 새 토큰으로 `AUTH`를 다시 보내고, 서버는 만료 뒤 60초 안의 다시 인증을 받음).
   * 그래서 앞당기는 여유 시간을 두지 않습니다. 새 토큰이 생기면 `onAccessTokenChange`로 열린 WebSocket이 `AUTH`를 다시 보냅니다.
   * 갱신이 실패해도(연결 실패 등) 다시 예약하지 않습니다: 끊긴 WebSocket의 인증 거절이나 다음 API 호출이 갱신을 이어 갑니다.
   */
  private scheduleRefresh(expiresAt: string | null): void {
    const ms = expiresAt ? Date.parse(expiresAt) : NaN;
    if (Number.isNaN(ms)) return;
    this.expiresAtMs = ms;
    this.refreshTimer = setTimeout(() => this.refreshWhenDue(), Math.min(Math.max(0, ms - Date.now()), MAX_TIMER_MS));
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.onVisibilityChange);
  }

  private cancelScheduledRefresh(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    this.expiresAtMs = null;
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.onVisibilityChange);
  }

  /** 타이머는 지금 시각이 만료 시각에 이르기 전에 돌 수도 있으므로(긴 대기를 쪼갠 경우) 시각을 다시 확인합니다. */
  private refreshWhenDue(): void {
    this.refreshTimer = null;
    if (this.expiresAtMs === null || !this.accessToken) return;
    const left = this.expiresAtMs - Date.now();
    if (left > 0) {
      this.refreshTimer = setTimeout(() => this.refreshWhenDue(), Math.min(left, MAX_TIMER_MS));
      return;
    }
    this.refreshAccessToken().catch(() => {});
  }

  /** 화면이 숨겨진 동안은 브라우저가 타이머를 늦출 수 있어서, 다시 보일 때 만료 시각이 지났으면 바로 갱신합니다. */
  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState !== "visible") return;
    if (this.expiresAtMs !== null && Date.now() >= this.expiresAtMs) {
      if (this.refreshTimer) clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
      this.refreshAccessToken().catch(() => {});
    }
  };

  handleSessionLost(): void {
    this.forget();
    this.lostListeners.forEach((l) => l());
  }

  async login(loginId: string, password: string): Promise<LoginResponse> {
    const result = await this.requireApi().auth.login({
      loginId,
      password,
      clientType: "CARE_APP",
      tokenDelivery: this.options.delivery,
    });
    this.setAccessToken(result.accessToken, result.accessTokenExpiresAt);
    if (this.options.delivery === "BODY" && result.refreshToken) this.options.refreshTokenStore.set(result.refreshToken);
    return result;
  }

  /**
   * 앱을 열었을 때 이어 갈 세션이 있는지. 쿠키(또는 저장된 갱신 토큰)로 접근 토큰을 받아 보고, 못 받으면 false.
   * 서버에 닿지 못한 경우는 `NetworkError`가 그대로 올라갑니다(로그인이 풀린 것이 아님).
   */
  async restore(): Promise<boolean> {
    return this.refreshAccessToken();
  }

  /**
   * 갱신 요청은 한 번에 하나만 보냅니다(F-AUTH-04 3번, 부록 B 335번). 서버가 갱신마다 갱신 토큰을 바꾸므로 두 번 보내면
   * 한쪽이 바뀐 값을 보내게 됩니다. 이 탭 안에서는 진행 중인 갱신을 함께 기다리고, 탭 사이는 `crossTab`이 하나만 보냅니다.
   */
  refreshAccessToken(): Promise<boolean> {
    this.inflight ??= this.doRefresh().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async doRefresh(): Promise<boolean> {
    if (this.options.delivery === "BODY" && !this.options.refreshTokenStore.get()) return false;
    const result = await this.crossTab.run(() => this.sendRefresh());
    if (result.kind === "lost") {
      this.forget();
      return false;
    }
    this.setAccessToken(result.accessToken, result.accessTokenExpiresAt);
    return true;
  }

  /** 서버에 갱신을 보냅니다. 본문 방식은 새 갱신 토큰을 받으면 바꿔 두고, `null`(유예 시간 안의 재시도)이면 가진 값을 그대로 둡니다. */
  private async sendRefresh(): Promise<SharedRefresh> {
    // 잠금을 기다리는 동안 다른 탭이 바꿔 둔 값을 쓰도록 여기서 다시 읽습니다.
    const stored = this.options.delivery === "BODY" ? this.options.refreshTokenStore.get() : null;
    if (this.options.delivery === "BODY" && !stored) return { kind: "lost" };
    try {
      const result = await this.requireApi().auth.refreshTokens(stored);
      if (this.options.delivery === "BODY" && result.refreshToken) this.options.refreshTokenStore.set(result.refreshToken);
      return { kind: "ok", accessToken: result.accessToken, accessTokenExpiresAt: result.accessTokenExpiresAt };
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        // 갱신 토큰이 없거나 폐기됐거나 만료됨: 로그인이 풀린 것입니다.
        return { kind: "lost" };
      }
      // 서버 오류(5xx)와 연결 실패는 로그인이 풀린 것이 아닙니다. 갱신 토큰을 지키고 오류를 올립니다.
      throw error;
    }
  }

  /**
   * 내 비밀번호 변경(`CM-011`). 본문 방식이면 이 기기의 갱신 토큰을 함께 보내 이 기기의 세션을 남깁니다
   * (쿠키 방식은 쿠키로 서버가 압니다). 다른 기기의 갱신 토큰은 서버가 폐기합니다.
   */
  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    const refreshToken = this.options.delivery === "BODY" ? this.options.refreshTokenStore.get() : null;
    await this.requireApi().changeMyPassword({ currentPassword, newPassword, ...(refreshToken ? { refreshToken } : {}) });
  }

  /** 서버의 로그아웃은 실패해도 이 기기에서는 로그인이 풀린 것으로 칩니다. */
  async logout(pushTokenId?: string): Promise<void> {
    try {
      await this.requireApi().logout(pushTokenId);
    } finally {
      this.forget();
    }
  }

  private forget(): void {
    this.setAccessToken(null);
    this.options.refreshTokenStore.clear();
  }

  private requireApi(): CareApi {
    if (!this.api) throw new Error("SessionManager에 API가 이어지지 않았습니다.");
    return this.api;
  }
}
