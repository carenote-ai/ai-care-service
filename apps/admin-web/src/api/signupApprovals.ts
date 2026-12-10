// 가입 승인(`AD-020`, 이슈 #88) 호출. 경로·본문은 명세 02 F-AUTH-02와 `@ai-care/contracts`(users·agencies)를 따릅니다.
// 서버는 #86(PR #451)입니다. `api/index.ts`는 고치지 않습니다.
import { AgencyOption, UserApprovalResponse, UserListItem, type UserApprovalRequest } from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

/** 승인 대기 목록 한 쪽 */
export interface PendingSignupPage {
  items: UserListItem[];
  nextCursor: string | null;
}

/** 승인 대기 목록 한 쪽의 개수. 규약 5-1의 기본값(20)입니다. */
export const PENDING_SIGNUP_PAGE_SIZE = 20;

/** 기관 이름을 붙일 때 한 번에 받는 개수. 규약 5-1의 최대값(100)입니다. */
const AGENCY_PAGE_SIZE = 100;

export interface SignupApprovalsApi {
  /** `GET /users?status=PENDING` (관리자). 커서 방식입니다. 서버는 같은 기관의 신청만 돌려줍니다. */
  listPendingSignups(cursor?: string | null): Promise<PendingSignupPage>;
  /** `POST /users/{userId}/approval` (관리자). 이미 처리된 신청이면 409 `USER_STATUS_CONFLICT`입니다. */
  decideSignup(userId: string, body: UserApprovalRequest): Promise<UserApprovalResponse>;
  /** `GET /agencies`. 표의 기관 이름만 씁니다. 커서를 끝까지 따라갑니다. */
  listSignupAgencies(): Promise<AgencyOption[]>;
}

export function createSignupApprovalsApi({ authed }: ApiHttp): SignupApprovalsApi {
  return {
    async listPendingSignups(cursor) {
      const query = new URLSearchParams({ status: "PENDING", limit: String(PENDING_SIGNUP_PAGE_SIZE) });
      if (cursor) query.set("cursor", cursor);
      const page = await authed.requestPage<unknown>("GET", `/users?${query.toString()}`);
      return { items: parsed(UserListItem.array(), page.data), nextCursor: page.meta.nextCursor ?? null };
    },
    async decideSignup(userId, body) {
      const data = await authed.request<unknown>("POST", `/users/${encodeURIComponent(userId)}/approval`, { body });
      return parsed(UserApprovalResponse, data);
    },
    async listSignupAgencies() {
      const items: AgencyOption[] = [];
      let cursor: string | null = null;
      do {
        const query = new URLSearchParams({ limit: String(AGENCY_PAGE_SIZE) });
        if (cursor) query.set("cursor", cursor);
        const page = await authed.requestPage<unknown>("GET", `/agencies?${query.toString()}`);
        // 관리자 토큰이면 대표 이메일·전화까지 오지만(`AgencyListItem`) 이 화면은 이름만 씁니다. 나머지는 들고 있지 않습니다.
        items.push(...parsed(AgencyOption.array(), page.data).map(({ id, name }) => ({ id, name })));
        cursor = page.meta.nextCursor ?? null;
      } while (cursor);
      return items;
    },
  };
}
