// 사용자 목록 화면(`AD-021`, 이슈 #163) 시험의 가짜 경로. `testing/fakeServer.ts`는 고치지 않고 `FakeServer.on`으로 등록합니다.
// 서버(`backend/api/src/users`)의 규칙 가운데 화면이 기대는 것만 흉내 냅니다: `GET /users?status=&role=`는 이름·ID 순,
// `PATCH /users/{userId}`는 초기화(`ACTIVE`만)·정지(`ACTIVE`만, 1·2차 배정이면 409 `USER_HAS_ALERT_ASSIGNMENT`)·해제(`SUSPENDED`만).
import { UserAccountActionRequest, type UserListItem } from "@ai-care/contracts";
import { json, type FakeServer } from "../fakeServer";
import { AGENCIES, AGENCY_ID } from "./signupApprovals";

export const TEMP_PASSWORD = "Tmp4pass9Xk2";

export function member(n: number, overrides: Partial<UserListItem> = {}): UserListItem {
  return {
    id: `00000000-0000-4000-8000-0000000002${String(n).padStart(2, "0")}`,
    name: `가상사용자${String(n).padStart(2, "0")}`,
    role: "CARE_WORKER",
    status: "ACTIVE",
    agencyId: AGENCY_ID,
    appliedAt: "2026-12-09T01:30:00Z",
    phone: `010-0000-00${String(n).padStart(2, "0")}`,
    mustChangePassword: false,
    ...overrides,
  };
}

export interface UserFakeOptions {
  users?: UserListItem[];
  /** 이 계정은 1·2차로 배정돼 정지하면 409 */
  assignedIds?: string[];
  /** 한 쪽 개수. 넘으면 `nextCursor`를 줍니다. */
  pageSize?: number;
}

function fail(status: number, code: string, message: string, details: unknown = null) {
  return json(status, { error: { code, message, details, traceId: "00000000-0000-4000-8000-000000000000" } });
}

export function installUserFakes(server: FakeServer, options: UserFakeOptions = {}) {
  const state = { users: (options.users ?? [member(1), member(2, { role: "GUARDIAN" }), member(3, { status: "SUSPENDED" })]).map((u) => ({ ...u })) };
  const pageSize = options.pageSize ?? 20;
  const key = (u: { name: string; id: string }) => `${u.name}\u0000${u.id}`;

  server.on("GET", "/users", ({ url }) => {
    const status = url.searchParams.get("status");
    const role = url.searchParams.get("role");
    const cursor = url.searchParams.get("cursor");
    const matched = state.users
      .filter((u) => (!status || u.status === status) && (!role || u.role === role))
      .sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
      .filter((u) => !cursor || key(u) > cursor);
    const page = matched.slice(0, pageSize);
    const last = page[page.length - 1];
    return json(200, { data: page, meta: { traceId: "t", nextCursor: matched.length > pageSize && last ? key(last) : null } });
  });

  server.on("GET", "/agencies", () => json(200, { data: AGENCIES, meta: { traceId: "t", nextCursor: null } }));

  for (const user of state.users) {
    server.on("PATCH", `/users/${user.id}`, ({ account, body }) => {
      if (account.role !== "ADMIN") return fail(403, "AUTH_ROLE_FORBIDDEN", "권한이 없습니다.");
      const parsedBody = UserAccountActionRequest.safeParse(body);
      if (!parsedBody.success) return fail(400, "VALIDATION_FAILED", "입력값을 확인해 주세요.");
      const target = state.users.find((u) => u.id === user.id)!;
      const { action } = parsedBody.data;
      if (action === "RESET_PASSWORD") {
        if (target.status !== "ACTIVE") return fail(409, "USER_STATUS_CONFLICT", "처리할 수 없는 상태입니다.", { status: target.status });
        target.mustChangePassword = true;
        return json(200, { data: { id: target.id, status: target.status, mustChangePassword: true, temporaryPassword: TEMP_PASSWORD }, meta: { traceId: "t" } });
      }
      if (action === "SUSPEND") {
        if (target.status !== "ACTIVE") return fail(409, "USER_STATUS_CONFLICT", "처리할 수 없는 상태입니다.", { status: target.status });
        if (options.assignedIds?.includes(target.id)) return fail(409, "USER_HAS_ALERT_ASSIGNMENT", "1·2차 담당으로 배정된 계정입니다. 배정을 먼저 바꿔 주세요.");
        target.status = "SUSPENDED";
      } else {
        if (target.status !== "SUSPENDED") return fail(409, "USER_STATUS_CONFLICT", "처리할 수 없는 상태입니다.", { status: target.status });
        target.status = "ACTIVE";
      }
      return json(200, { data: { id: target.id, status: target.status, mustChangePassword: target.mustChangePassword ?? false, temporaryPassword: null }, meta: { traceId: "t" } });
    });
  }
  return state;
}
