// 인증 API 호출 함수. 경로와 본문은 명세 06 2-1 그대로입니다.
import type { Http } from "./client.js";
import type { LoginRequest, LoginResponse, RefreshResponse } from "./types.js";

/** 로그인. 접근 토큰 없이 부릅니다. */
export function login(http: Http, body: LoginRequest): Promise<LoginResponse> {
  return http.request<LoginResponse>("POST", "/auth/sessions", { body });
}

/**
 * 접근 토큰 갱신. 접근 토큰 없이 부릅니다.
 * 쿠키 방식(`refreshToken`이 `null`)이면 본문 없이 쿠키로, 본문 방식이면 갱신 토큰을 싣습니다.
 *
 * 서버는 갱신할 때마다 갱신 토큰을 바꿉니다. 응답이 오기 전에 페이지를 새로고침하거나 뒤로 가면 브라우저가 요청을 끊어
 * 새 쿠키(`Set-Cookie`)를 버리고 옛 쿠키가 남습니다. 옛 쿠키는 유예 시간(`refresh_reuse_grace_sec`) 안에는 통하지만 그 뒤에 다시
 * 가면 서버가 재사용으로 보고 세션 묶음을 폐기해 로그인이 풀립니다. 그래서 `keepalive`로 페이지가 바뀌어도 응답까지 받게 합니다.
 */
export function refreshTokens(http: Http, refreshToken: string | null): Promise<RefreshResponse> {
  return http.request<RefreshResponse>("POST", "/auth/tokens", { ...(refreshToken ? { body: { refreshToken } } : {}), keepalive: true });
}

/** 로그아웃. 그 기기의 푸시 토큰이 있으면 `pushTokenId`로 함께 폐기합니다(F-AUTH-04 4번). */
export function logout(http: Http, pushTokenId?: string): Promise<null> {
  return http.request<null>("DELETE", "/auth/sessions/current", pushTokenId ? { body: { pushTokenId } } : {});
}
