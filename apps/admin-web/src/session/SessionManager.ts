// 관리자 로그인 세션. 접근 토큰은 이 객체의 메모리에만 두고, 갱신 토큰은 서버가 내준 HttpOnly 쿠키에만 있습니다.
// `localStorage`·`sessionStorage`에는 아무것도 쓰지 않습니다(이슈 #84 완료 조건 3, 하지 말 것 1).
// care-app의 `src/session/SessionManager.ts`에서 쿠키 방식만 남긴 것입니다.
import { ApiError, type AdminApi, type LoginResponse, type SessionPort } from "../api/index.js";
import { createBrowserCrossTabRefresh, type CrossTabRefresh, type SharedRefresh } from "./crossTabRefresh.js";

/** `setTimeout`이 받는 가장 긴 시간(약 24.8일). */
const MAX_TIMER_MS = 2 ** 31 - 1;

export class SessionManager implements SessionPort {
  private accessToken: string | null = null;
  private api: AdminApi | null = null;
  private inflight: Promise<boolean> | null = null;
  private readonly lostListeners = new Set<() => void>();
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly crossTab: CrossTabRefresh;

  /** `crossTab`: 탭 사이 갱신 조정. 없으면 브라우저의 Web Locks·BroadcastChannel을 씁니다(없는 환경은 탭 안 규칙만). */
  constructor(crossTab?: CrossTabRefresh) {
    this.crossTab = crossTab ?? createBrowserCrossTabRefresh();
  }

  /** `createAdminApi`가 이 객체를 먼저 받아야 하므로 API는 나중에 이어 줍니다. */
  attach(api: AdminApi): void {
    this.api = api;
  }

  getAccessToken(): string | null {
    return this.accessToken;
  }

  /** 갱신까지 실패해 로그인이 풀렸을 때 불립니다. 부른 쪽을 지우는 함수를 돌려줍니다. */
  onSessionLost(listener: () => void): () => void {
    this.lostListeners.add(listener);
    return () => this.lostListeners.delete(listener);
  }

  /**
   * 비밀번호 확인. 서버가 `ADMIN`이 아닌 계정을 403 `AUTH_ROLE_FORBIDDEN`으로 거부합니다(auth.service, `clientType: ADMIN_WEB`).
   * 관리자 이메일 인증번호(F-AUTH-10, `AD-002`)는 #164가 이 응답에 `challengeId`를 더하면서 이 자리에 끼웁니다:
   * 그때는 여기서 접근 토큰을 쥐지 않고 인증번호 확인 응답에서 쥡니다.
   */
  async login(loginId: string, password: string): Promise<LoginResponse> {
    const result = await this.requireApi().login(loginId, password);
    this.setAccessToken(result.accessToken, result.accessTokenExpiresAt);
    return result;
  }

  /** 새로 고침·처음 열 때: 쿠키로 접근 토큰을 받아 봅니다. 서버에 닿지 못하면 `NetworkError`가 그대로 올라갑니다. */
  restore(): Promise<boolean> {
    return this.refreshAccessToken();
  }

  /**
   * 갱신 요청은 한 번에 하나만 보냅니다(F-AUTH-04 3번, 부록 B 335번). 서버가 갱신마다 쿠키의 갱신 토큰을 바꾸므로 두 번 보내면
   * 한쪽이 바뀐 값을 보내게 됩니다. 이 탭 안에서는 진행 중인 갱신을 함께 기다리고, 탭 사이는 `crossTab`이 하나만 보냅니다.
   */
  refreshAccessToken(): Promise<boolean> {
    this.inflight ??= this.doRefresh().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async doRefresh(): Promise<boolean> {
    const result = await this.crossTab.run(() => this.sendRefresh());
    if (result.kind === "lost") {
      this.setAccessToken(null);
      return false;
    }
    this.setAccessToken(result.accessToken, result.accessTokenExpiresAt);
    return true;
  }

  /** 서버에 갱신을 보냅니다. 새 갱신 토큰은 서버가 쿠키로 바꿔 둡니다. */
  private async sendRefresh(): Promise<SharedRefresh> {
    try {
      const result = await this.requireApi().refreshTokens();
      return { kind: "ok", accessToken: result.accessToken, accessTokenExpiresAt: result.accessTokenExpiresAt };
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        // 쿠키가 없거나 폐기·만료됨: 로그인이 풀린 것입니다.
        return { kind: "lost" };
      }
      // 서버 오류(5xx)·연결 실패는 로그인이 풀린 것이 아닙니다.
      throw error;
    }
  }

  handleSessionLost(): void {
    this.setAccessToken(null);
    this.lostListeners.forEach((l) => l());
  }

  /**
   * 서버에 알리지 않고 이 탭의 메모리 토큰만 버립니다.
   * 로컬에서 같은 브라우저로 care-app(5173)과 admin-web(5174)을 함께 열면 쿠키는 포트를 가리지 않아 `refresh_token`을 함께 씁니다.
   * 그 쿠키로 이은 세션이 관리자가 아닐 때 서버 로그아웃을 부르면 담당자의 갱신 토큰을 폐기해 care-app 로그인이 풀리므로 이것만 씁니다.
   */
  discard(): void {
    this.setAccessToken(null);
  }

  /** 서버의 로그아웃이 실패해도 이 브라우저에서는 로그인이 풀린 것으로 칩니다. */
  async logout(): Promise<void> {
    try {
      if (this.accessToken) await this.requireApi().logout();
    } finally {
      this.setAccessToken(null);
    }
  }

  private setAccessToken(token: string | null, expiresAt: string | null = null): void {
    this.accessToken = token;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    if (!token || !expiresAt) return;
    // 접근 토큰이 끝나는 시각(서버가 준 값)에 미리 갱신합니다. 실패하면 다음 API 호출의 401이 갱신을 이어 갑니다.
    const ms = Date.parse(expiresAt);
    if (Number.isNaN(ms)) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.refreshAccessToken()
        .then((ok) => {
          if (!ok) this.handleSessionLost();
        })
        .catch(() => {});
    }, Math.min(Math.max(0, ms - Date.now()), MAX_TIMER_MS));
  }

  private requireApi(): AdminApi {
    if (!this.api) throw new Error("SessionManager에 API가 이어지지 않았습니다.");
    return this.api;
  }
}
