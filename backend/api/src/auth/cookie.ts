// 갱신 토큰 쿠키와 요청 위조 검사 (명세 02 F-AUTH-04 "갱신 토큰 전달", 부록 B 236번 — 보안 파트 검토 전, G-107).
// 쿠키 라이브러리를 더하지 않으려고 필요한 만큼만 직접 읽고 씁니다.
import { appErrorOf } from "@ai-care/shared";

/** 쿠키 이름 (명세 F-AUTH-04) */
export const REFRESH_COOKIE = "refresh_token";
/** 쿠키가 가는 경로. 인증 API(`/api/v1/auth/*`)에만 붙습니다. */
export const REFRESH_COOKIE_PATH = "/api/v1/auth";
/** 쿠키로 부르는 요청이 싣는 고정 헤더 */
export const WEB_REQUEST_HEADER = "x-requested-with";
export const WEB_REQUEST_HEADER_VALUE = "carenote-web";

/** `Cookie` 요청 헤더를 이름→값으로 읽습니다. 같은 이름이 여러 번 있으면 처음 것입니다. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) {
      continue;
    }
    const name = part.slice(0, index).trim();
    if (name !== "" && !Object.hasOwn(cookies, name)) {
      try {
        cookies[name] = decodeURIComponent(part.slice(index + 1).trim());
      } catch {
        // 깨진 값은 없는 것으로 봅니다.
      }
    }
  }
  return cookies;
}

/**
 * 갱신 토큰 쿠키. `HttpOnly`, `SameSite=Strict`, `Path=/api/v1/auth`이고 `Secure`는 `secure`가 참일 때 붙습니다.
 * 유효기간이 쓸 때마다 다시 잡히므로(F-AUTH-04) 갱신할 때도 새 유효기간으로 다시 내보냅니다.
 */
export function buildRefreshCookie(token: string, expiresAt: Date, options: { secure: boolean; now?: Date }): string {
  const now = options.now ?? new Date();
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / 1000));
  return [
    `${REFRESH_COOKIE}=${encodeURIComponent(token)}`,
    `Path=${REFRESH_COOKIE_PATH}`,
    `Expires=${expiresAt.toUTCString()}`,
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Strict",
    ...(options.secure ? ["Secure"] : []),
  ].join("; ");
}

/** 로그아웃에서 브라우저의 쿠키를 지웁니다. */
export function buildClearRefreshCookie(options: { secure: boolean }): string {
  return [
    `${REFRESH_COOKIE}=`,
    `Path=${REFRESH_COOKIE_PATH}`,
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    "Max-Age=0",
    "HttpOnly",
    "SameSite=Strict",
    ...(options.secure ? ["Secure"] : []),
  ].join("; ");
}

/** 환경변수 `WEB_ORIGINS`(쉼표로 나눈 주소 목록)를 읽습니다. 끝의 `/`는 뗍니다. 없으면 빈 목록(쿠키 요청은 모두 거절). */
export function parseWebOrigins(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter((origin) => origin !== "");
}

const LOCAL_HTTP_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

/**
 * `Secure` 속성을 붙일지. 명세는 "로컬 http 제외"라고만 하므로, 허용한 주소가 모두 로컬 http일 때만 뗍니다.
 * 주소가 하나라도 https(또는 로컬이 아닌 곳)이거나 목록이 비어 있으면 붙입니다.
 */
export function shouldMarkCookieSecure(webOrigins: readonly string[]): boolean {
  return !(webOrigins.length > 0 && webOrigins.every((origin) => LOCAL_HTTP_ORIGIN.test(origin)));
}

/**
 * 쿠키로 부르는 요청의 위조 검사 (G-107). 고정 헤더 `X-Requested-With: carenote-web`이 없거나
 * `Origin`이 허용 목록에 없으면(헤더가 없는 경우 포함) 401 `AUTH_TOKEN_INVALID`입니다.
 */
export function assertWebRequest(headers: Record<string, string | string[] | undefined>, webOrigins: readonly string[]): void {
  const requestedWith = headers[WEB_REQUEST_HEADER];
  const origin = headers.origin;
  if (requestedWith !== WEB_REQUEST_HEADER_VALUE || typeof origin !== "string" || !webOrigins.includes(origin)) {
    throw appErrorOf("AUTH_TOKEN_INVALID");
  }
}
