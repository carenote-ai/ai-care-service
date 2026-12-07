// 로그인 세션: 접근 토큰은 메모리에만, 갱신 토큰은 쿠키(PC 브라우저) 또는 `RefreshTokenStore`(껍데기)에 둡니다.
import { ApiError, type CareApi, type LoginResponse, type SessionPort, type TokenDelivery } from "../api/index.js";
import type { RefreshTokenStore } from "./refreshTokenStore.js";

export interface SessionManagerOptions {
  delivery: TokenDelivery;
  refreshTokenStore: RefreshTokenStore;
}

export class SessionManager implements SessionPort {
  private accessToken: string | null = null;
  private api: CareApi | null = null;
  private inflight: Promise<boolean> | null = null;
  private readonly lostListeners = new Set<() => void>();
  private readonly tokenListeners = new Set<() => void>();

  constructor(private readonly options: SessionManagerOptions) {}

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

  private setAccessToken(token: string | null): void {
    this.accessToken = token;
    if (token) this.tokenListeners.forEach((l) => l());
  }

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
    this.setAccessToken(result.accessToken);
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

  refreshAccessToken(): Promise<boolean> {
    this.inflight ??= this.doRefresh().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async doRefresh(): Promise<boolean> {
    const stored = this.options.delivery === "BODY" ? this.options.refreshTokenStore.get() : null;
    if (this.options.delivery === "BODY" && !stored) return false;
    try {
      const result = await this.requireApi().auth.refreshTokens(stored);
      this.setAccessToken(result.accessToken);
      return true;
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        // 갱신 토큰이 없거나 폐기됐거나 만료됨: 로그인이 풀린 것입니다.
        this.forget();
        return false;
      }
      // 서버 오류(5xx)와 연결 실패는 로그인이 풀린 것이 아닙니다. 갱신 토큰을 지키고 오류를 올립니다.
      throw error;
    }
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
