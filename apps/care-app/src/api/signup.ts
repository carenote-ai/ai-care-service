// 담당자 가입 신청·재신청, 보호자 가입, 가입 화면의 기관 목록 (명세 02 F-AUTH-01~03, 06장 2-1·2-2, 이슈 #86·#87·#119).
// 요청·응답 형식은 `@ai-care/contracts`의 것을 그대로 씁니다. 입력값(이름·전화번호·비밀번호)은 오류 메시지나 로그에 싣지 않습니다.
import {
  AgencyOption as AgencyOptionSchema,
  GuardianSignupResponse as GuardianSignupResponseSchema,
  SignupResponse as SignupResponseSchema,
  type AgencyOption,
  type GuardianSignupRequest,
  type GuardianSignupResponse,
  type ReapplicationRequest,
  type SignupResponse,
  type StaffSignupRequest,
} from "@ai-care/contracts";
import { NetworkError, type Http } from "./client.js";

/** 한 번에 받을 기관 수. 커서 목록의 최댓값(규약 5-3)입니다. */
const AGENCY_PAGE_LIMIT = 100;

function parseSignupResponse(data: unknown): SignupResponse {
  const parsed = SignupResponseSchema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/** `POST /users` 담당자 가입 신청(인증 없음). 201 `{ id, status: "PENDING" }`. 있는 로그인 ID는 409 `USER_LOGIN_ID_TAKEN`. */
export async function signup(http: Http, body: StaffSignupRequest): Promise<SignupResponse> {
  return parseSignupResponse(await http.request<unknown>("POST", "/users", { body }));
}

/**
 * `POST /users` 보호자 가입(인증 없음, 초대 코드). 201 `{ id, status: "ACTIVE" }`.
 * 쓴 코드는 409 `REGISTRATION_CODE_USED`, 만료·취소·없는 코드는 409 `REGISTRATION_CODE_EXPIRED`.
 */
export async function signupGuardian(http: Http, body: GuardianSignupRequest): Promise<GuardianSignupResponse> {
  const parsed = GuardianSignupResponseSchema.safeParse(await http.request<unknown>("POST", "/users", { body }));
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/** `POST /users/me/reapplication` 반려된 본인이 고친 값으로 다시 신청. 반려된 계정이 아니면 409 `USER_STATUS_CONFLICT`. */
export async function reapply(http: Http, body: ReapplicationRequest): Promise<SignupResponse> {
  return parseSignupResponse(await http.request<unknown>("POST", "/users/me/reapplication", { body }));
}

/**
 * 가입 화면의 소속 기관 목록(`GET /agencies`, 인증 없이 부르면 ID와 이름만). 커서를 따라 끝까지 받습니다.
 * 형식이 맞지 않는 항목은 고를 수 없으므로 뺍니다.
 */
export async function listAgencyOptions(http: Http): Promise<AgencyOption[]> {
  const items = new Map<string, AgencyOption>();
  const usedCursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const query = new URLSearchParams({ limit: String(AGENCY_PAGE_LIMIT) });
    if (cursor) query.set("cursor", cursor);
    const page = await http.requestPage<unknown>("GET", `/agencies?${query.toString()}`);
    if (!Array.isArray(page.data)) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
    for (const raw of page.data) {
      const parsed = AgencyOptionSchema.safeParse(raw);
      if (parsed.success) items.set(parsed.data.id, { id: parsed.data.id, name: parsed.data.name });
    }
    const next = typeof page.meta.nextCursor === "string" ? page.meta.nextCursor : null;
    cursor = next && !usedCursors.has(next) ? next : null;
    if (cursor) usedCursors.add(cursor);
  } while (cursor);
  return [...items.values()];
}
