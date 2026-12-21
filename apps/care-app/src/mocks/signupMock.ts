// 담당자 가입·재신청, 보호자 초대 코드 가입·추가 연결, 가입 화면 기관 목록 mock (서버 #86·#119·#1002 `POST /users`, `POST /users/me/reapplication`, `POST /guardians`, `GET /agencies`).
// 검사는 서버와 같은 contracts 스키마로 하고, 오류 응답의 `details.fields`도 서버처럼 필드 이름과 사유 코드만 담습니다.
// 입력값은 계정 목록에만 두고 기록하지 않습니다. 비밀번호와 전화번호는 아예 보관하지 않습니다(mock 로그인은 비밀번호를 검사하지 않음).
import {
  GuardianLinkRequest,
  normalizeGuardianInviteCode,
  ReapplicationRequest,
  SignupRequest,
  type ErrorCode,
  type GuardianRecipientListItem,
  type GuardianSignupRequest,
  type StaffRole,
} from "@ai-care/contracts";
import { MOCK_AGENCIES, type MockAccount } from "./fixtures.js";

/** 화면을 볼 때 넣는 가상의 초대 코드. 실제 서버의 코드가 아닙니다. */
export const MOCK_INVITE_CODES = { valid: "MXCK-CXDE-AAAA", used: "MXCK-CXDE-BBBB", expired: "MXCK-CXDE-CCCC", alreadyLinked: "MXCK-CXDE-DDDD" } as const;

/** 보호자가 `GD-040`에서 `valid` 코드로 더 연결하는 가상의 어르신. `alreadyLinked`는 이미 연결된 어르신(`홍○○`)의 코드입니다. */
export const MOCK_LINKED_RECIPIENT: GuardianRecipientListItem = {
  id: "10000000-0000-4000-8000-000000000002",
  name: "김○○",
  phone: "010-0000-0002",
  condition: "NORMAL",
  activeIncident: null,
  lastReportDeliveredAt: null,
  agency: { name: "시범 기관", phone: "02-000-0000" },
};

export interface SignupMockDeps {
  accounts: MockAccount[];
  ok: (data: unknown, status?: number) => Response;
  okList: (data: unknown[]) => Response;
  fail: (code: ErrorCode, details?: unknown) => Response;
  /** 접근 토큰으로 계정 번호를 찾습니다. 실패면 오류 응답 */
  authenticateIndex: (req: Request) => number | Response;
}

export type SignupDecision = { decision: "APPROVE"; role: StaffRole } | { decision: "REJECT"; reason: string };

export interface SignupMock {
  handle(req: Request, path: string): Promise<Response> | null;
  /** 보호자가 `POST /guardians`로 더 연결한 어르신(보호자 홈 목록에 붙임) */
  linkedRecipients(): GuardianRecipientListItem[];
  /** 관리자의 승인·반려(`AD-020`) 흉내. 시험과 시연이 부릅니다. `PENDING`이 아니면 거짓 */
  decide(loginId: string, decision: SignupDecision): boolean;
}

function fieldsOf(issues: ReadonlyArray<{ path: PropertyKey[]; code: string }>) {
  return issues.map((issue) => ({ field: issue.path.map(String).join("."), reason: issue.code }));
}

export function createSignupMock({ accounts, ok, okList, fail, authenticateIndex }: SignupMockDeps): SignupMock {
  let seq = 0;
  const usedCodes = new Set([normalizeGuardianInviteCode(MOCK_INVITE_CODES.used)]);
  const newId = () => `50000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
  const agencyName = (id: string) => MOCK_AGENCIES.find((a) => a.id === id)?.name ?? null;

  async function signup(req: Request): Promise<Response> {
    const parsed = SignupRequest.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return fail("VALIDATION_FAILED", { fields: fieldsOf(parsed.error.issues) });
    const body = parsed.data;
    if (body.role === "GUARDIAN") return signupGuardian(body);
    const name = agencyName(body.agencyId);
    if (name === null) return fail("VALIDATION_FAILED", { fields: [{ field: "agencyId", reason: "not_found" }] });
    if (accounts.some((a) => a.loginId === body.loginId)) return fail("USER_LOGIN_ID_TAKEN");
    const id = newId();
    accounts.push({
      loginId: body.loginId,
      me: { id, name: body.name, role: body.role, status: "PENDING", agencyName: name, hasAlertAssignment: false, rejectedReason: null },
    });
    return ok({ id, status: "PENDING" }, 201);
  }

  /** 서버처럼 코드를 먼저 보고, 로그인 ID가 겹치면 코드를 쓰지 않은 채로 둡니다. */
  function signupGuardian(body: GuardianSignupRequest): Response {
    if (usedCodes.has(body.inviteCode)) return fail("REGISTRATION_CODE_USED");
    if (body.inviteCode !== normalizeGuardianInviteCode(MOCK_INVITE_CODES.valid)) return fail("REGISTRATION_CODE_EXPIRED");
    if (accounts.some((a) => a.loginId === body.loginId)) return fail("USER_LOGIN_ID_TAKEN");
    usedCodes.add(body.inviteCode);
    const id = newId();
    accounts.push({
      loginId: body.loginId,
      me: { id, name: body.name, role: "GUARDIAN", status: "ACTIVE", agencyName: null, hasAlertAssignment: false, rejectedReason: null },
    });
    return ok({ id, status: "ACTIVE" }, 201);
  }

  const linked: GuardianRecipientListItem[] = [];

  /** 로그인한 보호자의 추가 연결. 서버처럼 코드를 먼저 보고, 이미 연결된 어르신이면 코드를 쓰지 않습니다. */
  async function linkGuardian(req: Request): Promise<Response> {
    const index = authenticateIndex(req);
    if (index instanceof Response) return index;
    if (accounts[index]!.me.role !== "GUARDIAN") return fail("AUTH_ROLE_FORBIDDEN");
    const parsed = GuardianLinkRequest.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return fail("VALIDATION_FAILED", { fields: fieldsOf(parsed.error.issues) });
    const code = parsed.data.inviteCode;
    if (usedCodes.has(code)) return fail("REGISTRATION_CODE_USED");
    if (code === normalizeGuardianInviteCode(MOCK_INVITE_CODES.alreadyLinked)) return fail("GUARDIAN_ALREADY_LINKED");
    if (code !== normalizeGuardianInviteCode(MOCK_INVITE_CODES.valid)) return fail("REGISTRATION_CODE_EXPIRED");
    usedCodes.add(code);
    linked.push(MOCK_LINKED_RECIPIENT);
    return ok({ id: newId(), recipientId: MOCK_LINKED_RECIPIENT.id }, 201);
  }

  async function reapply(req: Request): Promise<Response> {
    const index = authenticateIndex(req);
    if (index instanceof Response) return index;
    const account = accounts[index]!;
    if (account.me.status !== "REJECTED") return fail("USER_STATUS_CONFLICT", { status: account.me.status });
    const parsed = ReapplicationRequest.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return fail("VALIDATION_FAILED", { fields: fieldsOf(parsed.error.issues) });
    const name = agencyName(parsed.data.agencyId);
    if (name === null) return fail("VALIDATION_FAILED", { fields: [{ field: "agencyId", reason: "not_found" }] });
    account.me = { ...account.me, name: parsed.data.name, role: parsed.data.role, agencyName: name, status: "PENDING", rejectedReason: null };
    return ok({ id: account.me.id, status: "PENDING" });
  }

  return {
    handle(req, path) {
      if (req.method === "POST" && path === "/users") return signup(req);
      if (req.method === "POST" && path === "/users/me/reapplication") return reapply(req);
      if (req.method === "POST" && path === "/guardians") return linkGuardian(req);
      if (req.method === "GET" && path === "/agencies") return Promise.resolve(okList(MOCK_AGENCIES.map((a) => ({ ...a }))));
      return null;
    },
    linkedRecipients: () => linked.map((item) => ({ ...item })),
    decide(loginId, decision) {
      const account = accounts.find((a) => a.loginId === loginId);
      if (!account || account.me.status !== "PENDING") return false;
      account.me =
        decision.decision === "APPROVE"
          ? { ...account.me, status: "ACTIVE", role: decision.role, rejectedReason: null }
          : { ...account.me, status: "REJECTED", rejectedReason: decision.reason };
      return true;
    },
  };
}
