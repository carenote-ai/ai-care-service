// admin-web이 부르는 API. 경로·본문은 명세 06장 2-1과 `@ai-care/contracts`를 따릅니다.
// 이 이슈(#84)는 새 서버 API를 만들지 않고, 이미 있는 인증·내 정보·대상자 목록만 부릅니다.
import { LoginResponse, Me, RecipientListItem, TokenRefreshResponse, type LoginRequestInput } from "@ai-care/contracts";
import { createHttp, NetworkError, type HttpConfig, type SessionPort } from "./client.js";

export { ApiError, isForbidden, NetworkError, type SessionPort } from "./client.js";
export type { LoginResponse, Me, RecipientListItem, TokenRefreshResponse } from "@ai-care/contracts";

/** 대상자 목록 한 쪽 */
export interface RecipientPage {
  items: RecipientListItem[];
  nextCursor: string | null;
}

/** 목록 한 쪽의 개수. 규약 5-1의 기본값(20)입니다. */
export const RECIPIENT_PAGE_SIZE = 20;

export interface AdminApi {
  /** `POST /auth/sessions`. admin-web은 `ADMIN_WEB`·`COOKIE`만 씁니다(부록 B 172·236번). */
  login(loginId: string, password: string): Promise<LoginResponse>;
  /** `POST /auth/tokens`. 본문 없이 HttpOnly 쿠키로 부릅니다. */
  refreshTokens(): Promise<TokenRefreshResponse>;
  /** `DELETE /auth/sessions/current`. 서버가 갱신 토큰을 폐기하고 쿠키를 지웁니다. */
  logout(): Promise<void>;
  /** `GET /users/me` */
  getMe(): Promise<Me>;
  /** `GET /recipients` (관리자는 전체). 커서 방식입니다. */
  listRecipients(cursor?: string | null): Promise<RecipientPage>;
}

function parsed<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return result.data;
}

/**
 * `session`은 인증이 필요한 호출(내 정보, 대상자 목록, 로그아웃)에만 이어 줍니다.
 * 로그인·갱신은 접근 토큰 없이 부르고, 401이어도 "로그인이 풀림"으로 처리하지 않습니다(로그인 화면의 오류 문구로 보임).
 */
export function createAdminApi(config: HttpConfig, session: SessionPort): AdminApi {
  const anon = createHttp(config);
  const authed = createHttp(config, session);
  return {
    async login(loginId, password) {
      const body: LoginRequestInput = { loginId, password, clientType: "ADMIN_WEB", tokenDelivery: "COOKIE" };
      return parsed(LoginResponse, await anon.request<unknown>("POST", "/auth/sessions", { body }));
    },
    async refreshTokens() {
      return parsed(TokenRefreshResponse, await anon.request<unknown>("POST", "/auth/tokens"));
    },
    async logout() {
      await authed.request<null>("DELETE", "/auth/sessions/current");
    },
    async getMe() {
      return parsed(Me, await authed.request<unknown>("GET", "/users/me"));
    },
    async listRecipients(cursor) {
      const query = new URLSearchParams({ limit: String(RECIPIENT_PAGE_SIZE) });
      if (cursor) query.set("cursor", cursor);
      const page = await authed.requestPage<unknown>("GET", `/recipients?${query.toString()}`);
      return { items: parsed(RecipientListItem.array(), page.data), nextCursor: page.meta.nextCursor ?? null };
    },
  };
}
