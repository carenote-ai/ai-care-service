// 사용자(`AD-021` 사용자 목록, 이슈 #163) 호출. 경로·본문은 명세 02 F-AUTH-09와 `@ai-care/contracts`(users)를 따릅니다.
// 승인 대기 목록(`AD-020`)은 `signupApprovals.ts`입니다. `api/index.ts`는 고치지 않습니다.
import { UserAccountActionResponse, UserListItem, type Role, type UserAccountActionRequest, type UserStatus } from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

/** 사용자 목록 한 쪽 */
export interface UserPage {
  items: UserListItem[];
  nextCursor: string | null;
}

/** 사용자 목록 한 쪽의 개수. 규약 5-1의 기본값(20)입니다. */
export const USER_PAGE_SIZE = 20;

export interface UsersApi {
  /** `GET /users` (관리자). `status`·`role` 필터와 커서. 담당자·보호자의 전화번호가 함께 옵니다. */
  listUsers(filter: { status?: UserStatus; role?: Role }, cursor?: string | null): Promise<UserPage>;
  /**
   * `PATCH /users/{userId}` (관리자). 임시 비밀번호 초기화·정지·해제.
   * 초기화 응답의 `temporaryPassword`는 이 응답에만 있습니다. 1·2차 배정 계정 정지는 409 `USER_HAS_ALERT_ASSIGNMENT`입니다.
   */
  actOnUser(userId: string, body: UserAccountActionRequest): Promise<UserAccountActionResponse>;
}

export function createUsersApi({ authed }: ApiHttp): UsersApi {
  return {
    async listUsers(filter, cursor) {
      const query = new URLSearchParams({ limit: String(USER_PAGE_SIZE) });
      if (filter.status) query.set("status", filter.status);
      if (filter.role) query.set("role", filter.role);
      if (cursor) query.set("cursor", cursor);
      const page = await authed.requestPage<unknown>("GET", `/users?${query.toString()}`);
      return { items: parsed(UserListItem.array(), page.data), nextCursor: page.meta.nextCursor ?? null };
    },
    async actOnUser(userId, body) {
      const data = await authed.request<unknown>("PATCH", `/users/${encodeURIComponent(userId)}`, { body });
      return parsed(UserAccountActionResponse, data);
    },
  };
}
