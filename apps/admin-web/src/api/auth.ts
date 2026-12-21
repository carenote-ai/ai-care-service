// 인증·내 정보 호출. 경로·본문은 명세 06장 2-1과 `@ai-care/contracts`를 따릅니다.
import { LoginResponse, Me, TokenRefreshResponse, type LoginRequestInput } from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

export interface AuthApi {
  /** `POST /auth/sessions`. admin-web은 `ADMIN_WEB`·`COOKIE`만 씁니다(부록 B 172·236번). */
  login(loginId: string, password: string): Promise<LoginResponse>;
  /**
   * `POST /auth/tokens`. 본문 없이 HttpOnly 쿠키로 부릅니다.
   * 서버가 갱신마다 쿠키를 바꾸므로, 응답 전에 새로고침·뒤로가기로 요청이 끊기면 옛 쿠키가 남아 유예 시간 뒤 세션이 폐기됩니다.
   * 그래서 `keepalive`로 페이지가 바뀌어도 응답까지 받습니다(care-app `src/api/auth.ts`와 같은 이유).
   */
  refreshTokens(): Promise<TokenRefreshResponse>;
  /** `DELETE /auth/sessions/current`. 서버가 갱신 토큰을 폐기하고 쿠키를 지웁니다. */
  logout(): Promise<void>;
  /** `GET /users/me` */
  getMe(): Promise<Me>;
}

/**
 * 로그인·갱신은 접근 토큰 없이 부르고, 401이어도 "로그인이 풀림"으로 처리하지 않습니다(로그인 화면의 오류 문구로 보임).
 * 내 정보·로그아웃은 토큰을 실어 부릅니다.
 */
export function createAuthApi({ anon, authed }: ApiHttp): AuthApi {
  return {
    async login(loginId, password) {
      const body: LoginRequestInput = { loginId, password, clientType: "ADMIN_WEB", tokenDelivery: "COOKIE" };
      return parsed(LoginResponse, await anon.request<unknown>("POST", "/auth/sessions", { body }));
    },
    async refreshTokens() {
      return parsed(TokenRefreshResponse, await anon.request<unknown>("POST", "/auth/tokens", { keepalive: true }));
    },
    async logout() {
      await authed.request<null>("DELETE", "/auth/sessions/current");
    },
    async getMe() {
      return parsed(Me, await authed.request<unknown>("GET", "/users/me"));
    },
  };
}
