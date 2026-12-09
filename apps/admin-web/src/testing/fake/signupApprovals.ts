// 가입 승인 화면(`AD-020`, 이슈 #88) 시험의 가짜 경로. `testing/fakeServer.ts`는 고치지 않고 `FakeServer.on`으로 등록합니다.
// #86 서버(PR #451)의 규칙 가운데 화면이 기대는 것만 흉내 냅니다:
// `GET /users?status=…`는 그 상태만 이름·ID 순으로 주고 커서는 마지막 줄의 (이름, ID) 다음부터(keyset. 줄이 빠져도 다음 쪽이 밀리지 않음), `POST /users/{userId}/approval`은 `PENDING`이 아니면 409 `USER_STATUS_CONFLICT`(`details.status`),
// 다른 기관 신청은 403 `AUTH_ROLE_FORBIDDEN`. 본문 형식은 contracts `UserApprovalRequest`로 검사합니다(틀리면 400).
import { UserApprovalRequest, type AgencyListItem, type UserApprovalResponse, type UserListItem } from "@ai-care/contracts";
import { json, type FakeServer } from "../fakeServer";

export const AGENCY_ID = "00000000-0000-4000-8000-0000000000d1";
export const OTHER_AGENCY_ID = "00000000-0000-4000-8000-0000000000d2";

/** 관리자 토큰으로 부른 `GET /agencies`처럼 전체 항목(대표 이메일·전화 포함)을 줍니다. */
export const AGENCIES: AgencyListItem[] = [
  { id: AGENCY_ID, sido: "서울", sigungu: "가상구", name: "가상복지관", reportEmail: "agency@example.test", phone: "02-0000-0000" },
  { id: OTHER_AGENCY_ID, sido: "서울", sigungu: "가상구", name: "다른가상복지관", reportEmail: "other@example.test", phone: "02-0000-0001" },
];

/** 신청 하나. 전화번호는 화면에 나오면 안 되는지 확인하려고 알아보기 쉬운 가짜 값을 붙입니다(목록 응답에 서버가 싣지 않는 값). */
export function applicant(n: number, overrides: Partial<UserListItem> = {}): UserListItem {
  return {
    id: `00000000-0000-4000-8000-0000000001${String(n).padStart(2, "0")}`,
    name: `가상신청자${String(n).padStart(2, "0")}`,
    role: "CARE_WORKER",
    status: "PENDING",
    agencyId: AGENCY_ID,
    appliedAt: "2026-12-09T01:30:00Z",
    ...overrides,
  };
}

export interface SignupFakeOptions {
  users?: UserListItem[];
  /** 이 ID의 신청은 다른 관리자가 이미 처리한 것처럼, 화면의 첫 처리 요청 직전에 그 상태로 바꿉니다. */
  processedByOtherAdmin?: { id: string; status: "ACTIVE" | "REJECTED" };
  /** 이 기관의 신청은 403(다른 기관) */
  forbiddenAgencyId?: string;
  /** `GET /users`가 `status` 쿼리를 무시하고 모든 계정을 돌려줌(화면이 스스로 거르는지 확인) */
  ignoreStatusQuery?: boolean;
  /** 한 쪽 개수. 넘으면 `nextCursor`를 줍니다. */
  pageSize?: number;
  /** 커서가 있는 `GET /users`(더 보기)를 이 약속이 풀릴 때까지 붙잡아 둡니다. 응답 순서 경쟁 시험용 */
  holdNextPage?: Promise<void>;
  /** 있으면 `holdNextPage`는 이 ID의 줄 바로 뒤부터 받는 커서 요청만 붙잡습니다(다른 커서는 바로 답함). */
  holdOnlyAfterId?: string;
}

function fail(status: number, code: string, message: string, details: unknown = null) {
  return json(status, { error: { code, message, details, traceId: "00000000-0000-4000-8000-000000000000" } });
}

/** 가짜 경로를 등록하고, 시험이 들여다볼 상태(계정들)를 돌려줍니다. */
export function installSignupFakes(server: FakeServer, options: SignupFakeOptions = {}) {
  const state = { users: (options.users ?? [applicant(1), applicant(2, { role: "SOCIAL_WORKER" })]).map((u) => ({ ...u, rejectedReason: null as string | null })) };
  const pageSize = options.pageSize ?? 20;

  const key = (u: { name: string; id: string }) => `${u.name}\u0000${u.id}`;

  server.on("GET", "/users", async ({ url }) => {
    const status = url.searchParams.get("status");
    const cursor = url.searchParams.get("cursor");
    if (cursor && options.holdNextPage && (!options.holdOnlyAfterId || cursor.endsWith(`\u0000${options.holdOnlyAfterId}`))) await options.holdNextPage;
    const matched = state.users
      .filter((u) => options.ignoreStatusQuery || !status || u.status === status)
      .sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
      .filter((u) => !cursor || key(u) > cursor);
    const page = matched.slice(0, pageSize);
    const last = page[page.length - 1];
    const next = matched.length > pageSize && last ? key(last) : null;
    return json(200, { data: page.map(({ rejectedReason: _r, ...item }) => item), meta: { traceId: "t", nextCursor: next } });
  });

  server.on("GET", "/agencies", () => json(200, { data: AGENCIES, meta: { traceId: "t", nextCursor: null } }));

  for (const user of state.users) {
    server.on("POST", `/users/${user.id}/approval`, ({ account, body }) => {
      if (account.role !== "ADMIN") return fail(403, "AUTH_ROLE_FORBIDDEN", "권한이 없습니다.");
      const parsedBody = UserApprovalRequest.safeParse(body);
      if (!parsedBody.success) return fail(400, "VALIDATION_FAILED", "입력값을 확인해 주세요.");
      const target = state.users.find((u) => u.id === user.id)!;
      if (options.processedByOtherAdmin?.id === target.id && target.status === "PENDING") {
        target.status = options.processedByOtherAdmin.status;
      }
      if (options.forbiddenAgencyId && target.agencyId === options.forbiddenAgencyId) return fail(403, "AUTH_ROLE_FORBIDDEN", "이 앱에서 쓸 수 없는 계정입니다.");
      if (target.status !== "PENDING") return fail(409, "USER_STATUS_CONFLICT", "이미 처리된 가입 신청입니다.", { status: target.status });
      const decision = parsedBody.data;
      if (decision.decision === "APPROVE") {
        target.status = "ACTIVE";
        target.role = decision.role;
      } else {
        target.status = "REJECTED";
        target.rejectedReason = decision.reason;
      }
      const data: UserApprovalResponse = {
        id: target.id,
        status: target.status,
        role: target.role,
        approvedAt: decision.decision === "APPROVE" ? "2026-12-10T01:00:00Z" : null,
        rejectedReason: target.rejectedReason,
      };
      return json(200, { data, meta: { traceId: "t" } });
    });
  }

  return state;
}
