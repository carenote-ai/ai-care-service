// 사용자 API의 형식 (명세 02 F-AUTH-01·02, F-RCP-03 1번, 06장 2-1, 07장 4-1 `users`).
// 응답은 `{ data, meta: { traceId } }`, 목록은 `{ data: […], meta: { nextCursor, traceId } }`입니다(규약 5-3).
//
// - `GET /users` (관리자): 담당자 배정 화면(`status=ACTIVE`, #90)과 가입 승인 화면(`AD-020`, `status=PENDING`, #86)이 씁니다.
// - `POST /users` (인증 없음): 담당자 가입 신청(F-AUTH-01). 보호자 초대 코드 가입(F-AUTH-03, #119)도 같은 경로이고, 본문은 `SignupRequest`(역할로 나눔)입니다.
// - `POST /users/{userId}/approval` (관리자): 승인(역할 확정)·반려(F-AUTH-02).
// - `POST /users/me/reapplication` (반려된 본인): 고친 값으로 다시 신청(F-AUTH-02 4번, 부록 B 62번).
//
// 명세에 필드 이름이 없어 이 파일에서 정한 이름(명세 반영 PR 전까지 `[제안]`):
// `id`, `name`, `role`, `status`, `agencyId`, `appliedAt`, `loginId`, `password`, `phone`, `termsVersion`, `isTermsAgreed`, `isPrivacyAgreed`,
// `decision`(`APPROVE`·`REJECT`), `reason`, `rejectedReason`, `approvedAt`.
// 목록 항목에는 로그인 ID·이메일을 싣지 않습니다(허용 목록). 전화번호는 관리자 목록(`AD-021`)에만 싣습니다(#163).
// - `PATCH /users/me` (본인): 비밀번호 변경(`CM-011`, #163).
// - `PATCH /users/{userId}` (관리자): 임시 비밀번호 초기화·정지·해제(F-AUTH-09, #163).
import { z } from "zod";
import { CursorQuery, DateTime, Uuid } from "../common.js";
import { GuardianInviteCode, GuardianRelationship } from "../guardians/index.js";
import { Role, UserStatus } from "../enums/index.js";

/** `GET /users` 쿼리. 관리자만 부릅니다. 같은 기관의 계정만 돌려줍니다. */
export const UserListQuery = CursorQuery.extend({
  status: UserStatus.optional(),
  role: Role.optional(),
});
export type UserListQuery = z.infer<typeof UserListQuery>;

/** 사용자 목록의 `data[]` 한 항목. */
export const UserListItem = z.looseObject({
  id: Uuid,
  name: z.string(),
  /** 승인 전(`PENDING`·`REJECTED`)에는 신청 역할, 승인 뒤에는 확정 역할입니다. */
  role: Role,
  status: UserStatus,
  /** 소속 기관. 없으면 `null`. */
  agencyId: Uuid.nullable(),
  /**
   * 신청 시각(`AD-020`의 "신청 시각"). 다시 신청하면 그 시각입니다. 서버는 #86부터 항상 채웁니다.
   * 옛 서버의 응답도 읽도록 선택으로 둡니다(회의1202 14번).
   */
  appliedAt: DateTime.optional(),
  /**
   * 전화번호. 관리자 `GET /users`만 싣습니다(`AD-021`, 명세 01장 3). 담당자·보호자가 아니거나 값이 없으면 `null`.
   * 옛 서버의 응답도 읽도록 선택으로 둡니다. `[제안]` (이슈 #163)
   */
  phone: z.string().nullable().optional(),
  /** 임시 비밀번호로 초기화된 뒤 아직 새 비밀번호를 정하지 않았는가(`AD-021`의 표시). `[제안]` (이슈 #163) */
  mustChangePassword: z.boolean().optional(),
});
export type UserListItem = z.infer<typeof UserListItem>;

// ── 가입 신청 (F-AUTH-01) ──

/**
 * 담당자가 신청·확정할 수 있는 역할. `ADMIN`·`GUARDIAN`·`RECIPIENT`는 없습니다.
 * 가입 요청으로 역할을 올리는 길을 막습니다(결정1126 3-1). 보호자는 초대 코드 가입(#119)으로만 생깁니다.
 */
export const StaffRole = z.enum(["CARE_WORKER", "SOCIAL_WORKER"]);
export type StaffRole = z.infer<typeof StaffRole>;

/** 비밀번호 규칙: 8자 이상, 영문과 숫자를 모두 포함 (F-AUTH-01 `[제안]`). 해시로만 저장합니다. */
export const Password = z
  .string()
  .min(8)
  .max(128)
  .regex(/[A-Za-z]/, { message: "영문을 포함해야 합니다." })
  .regex(/\d/, { message: "숫자를 포함해야 합니다." });

/**
 * 지금 화면(`CM-022`)이 보여 주는 약관·개인정보 수집·이용 문구의 버전. 시연용 초안 문구입니다(부록 B 58번, 보안 파트 확인 대상).
 * 앱은 동의한 버전을 `termsVersion`에 싣고, 서버는 그 값과 서버 시각을 저장합니다(07장 `terms_version`·`terms_agreed_at`).
 */
export const CURRENT_TERMS_VERSION = "v1";

/** 담당자와 보호자의 가입이 함께 쓰는 항목. */
const personFields = {
  name: z.string().trim().min(1).max(50),
  /** 전화번호. 암호화해 저장합니다(`phone_enc`). */
  phone: z.string().trim().min(1).max(30),
  /** 동의한 약관 버전(`CURRENT_TERMS_VERSION`). */
  termsVersion: z.string().min(1).max(32),
  /** 서비스 이용 약관 동의(필수). */
  isTermsAgreed: z.literal(true),
  /** 개인정보 수집·이용 동의(필수). */
  isPrivacyAgreed: z.literal(true),
};

/** 로그인 ID와 비밀번호. 로그인 ID는 이메일 형식이고 메일 인증은 하지 않습니다. */
const credentialFields = {
  loginId: z.email().max(254),
  password: Password,
};

/** 담당자 가입·재신청이 함께 쓰는 신청 항목. */
const applicationFields = {
  ...personFields,
  /** 신청 역할. 승인할 때 관리자가 확정합니다(바꿀 수 있음). */
  role: StaffRole,
  /** 소속 기관(`GET /agencies`의 ID). */
  agencyId: Uuid,
};

/**
 * `POST /users` 담당자 가입 신청 본문. 계정은 `PENDING`으로 생깁니다.
 * - `role`이 `ADMIN`·`GUARDIAN`이면 400 `VALIDATION_FAILED`입니다. 초대 코드가 있는 보호자 가입은 아래 `GuardianSignupRequest`입니다.
 * - 로그인 ID(이메일 형식)가 이미 있으면 409 `USER_LOGIN_ID_TAKEN`입니다.
 */
export const StaffSignupRequest = z.object({
  ...credentialFields,
  ...applicationFields,
});
export type StaffSignupRequest = z.infer<typeof StaffSignupRequest>;

/**
 * `POST /users` 보호자 초대 코드 가입 본문 (F-AUTH-03). 코드가 유효하면 계정은 `ACTIVE`이고 코드의 대상자와 바로 연결됩니다.
 * - `inviteCode`가 없거나 모양이 다르면 400 `VALIDATION_FAILED`입니다(코드 없이 보호자로 가입하는 길은 없음).
 * - 이미 쓴 코드는 409 `REGISTRATION_CODE_USED`, 만료·취소된 코드와 없는 코드는 409 `REGISTRATION_CODE_EXPIRED`입니다.
 * - 로그인 ID가 이미 있으면 409 `USER_LOGIN_ID_TAKEN`이고 코드는 쓰이지 않습니다.
 */
export const GuardianSignupRequest = z.object({
  role: z.literal("GUARDIAN"),
  inviteCode: GuardianInviteCode,
  ...credentialFields,
  ...personFields,
  relationship: GuardianRelationship,
});
export type GuardianSignupRequest = z.infer<typeof GuardianSignupRequest>;

/**
 * `POST /users` 본문. `role`로 담당자 신청과 보호자 가입을 나눕니다. `ADMIN`·`RECIPIENT`는 400입니다.
 * 담당자 역할에 초대 코드를 함께 보내면 조용히 버리지 않고 400입니다.
 */
export const SignupRequest = z.discriminatedUnion("role", [
  StaffSignupRequest.extend({ inviteCode: z.undefined().optional() }),
  GuardianSignupRequest,
]);
export type SignupRequest = z.infer<typeof SignupRequest>;

/** `POST /users/me/reapplication` 본문. 로그인 ID·비밀번호는 그대로 두고 신청 항목만 고쳐 다시 냅니다. 반려된 계정만 부릅니다. */
export const ReapplicationRequest = z.object(applicationFields);
export type ReapplicationRequest = z.infer<typeof ReapplicationRequest>;

/** 보호자 가입 `POST /users`(201) 응답의 `data`. 연결된 대상자의 정보는 싣지 않습니다(로그인한 뒤 `GET /recipients`로 봄). */
export const GuardianSignupResponse = z.looseObject({
  id: Uuid,
  status: z.literal("ACTIVE"),
});
export type GuardianSignupResponse = z.infer<typeof GuardianSignupResponse>;

/** 담당자 가입 `POST /users`(201)·`POST /users/me/reapplication`(200) 응답의 `data`. 앱은 `CM-030`으로 갑니다. */
export const SignupResponse = z.looseObject({
  id: Uuid,
  status: z.literal("PENDING"),
});
export type SignupResponse = z.infer<typeof SignupResponse>;

// ── 승인·반려 (F-AUTH-02) ──

/**
 * `POST /users/{userId}/approval` 본문 (관리자).
 * - `APPROVE`: 역할을 확정해 `ACTIVE`로 바꿉니다. 신청 역할과 달라도 됩니다.
 * - `REJECT`: 사유(필수)를 남기고 `REJECTED`로 바꿉니다. 신청자가 `CM-030`에서 봅니다. 개인정보를 적지 않도록 화면에서 안내합니다.
 * `PENDING`이 아닌 계정(이미 처리됨)이면 409 `USER_STATUS_CONFLICT`입니다.
 */
export const UserApprovalRequest = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("APPROVE"), role: StaffRole }),
  z.object({ decision: z.literal("REJECT"), reason: z.string().trim().min(1).max(500) }),
]);
export type UserApprovalRequest = z.infer<typeof UserApprovalRequest>;

/** `POST /users/{userId}/approval` 응답의 `data`. */
export const UserApprovalResponse = z.looseObject({
  id: Uuid,
  status: z.enum(["ACTIVE", "REJECTED"]),
  role: Role,
  /** 승인 시각. 반려면 `null`. */
  approvedAt: DateTime.nullable(),
  /** 반려 사유. 승인이면 `null`. */
  rejectedReason: z.string().nullable(),
});
export type UserApprovalResponse = z.infer<typeof UserApprovalResponse>;

// ── 관리자의 계정 관리 (F-AUTH-09, 이슈 #163) ──
// 명세에 필드 이름이 없어 이 파일에서 정한 이름(`[제안]`): `action`(`RESET_PASSWORD`·`SUSPEND`·`RESUME`), `temporaryPassword`, `mustChangePassword`.

/**
 * `PATCH /users/{userId}` 본문 (관리자).
 * - `RESET_PASSWORD`: 임시 비밀번호로 바꾸고 `mustChangePassword`를 켭니다. 응답에 임시 비밀번호가 한 번만 옵니다.
 * - `SUSPEND`: `ACTIVE` → `SUSPENDED`. 1·2차로 배정된 계정은 409 `USER_HAS_ALERT_ASSIGNMENT`.
 * - `RESUME`: `SUSPENDED` → `ACTIVE`.
 * 상태가 맞지 않으면 409 `USER_STATUS_CONFLICT`입니다. 자기 자신은 정지할 수 없습니다(409).
 */
export const UserAccountActionRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("RESET_PASSWORD") }),
  z.object({ action: z.literal("SUSPEND") }),
  z.object({ action: z.literal("RESUME") }),
]);
export type UserAccountActionRequest = z.infer<typeof UserAccountActionRequest>;

/** `PATCH /users/{userId}` 응답의 `data`. `temporaryPassword`는 `RESET_PASSWORD`일 때만 있고 다시 조회할 수 없습니다. */
export const UserAccountActionResponse = z.looseObject({
  id: Uuid,
  status: UserStatus,
  mustChangePassword: z.boolean(),
  temporaryPassword: z.string().nullable(),
});
export type UserAccountActionResponse = z.infer<typeof UserAccountActionResponse>;

// ── 내 비밀번호 변경 (F-AUTH-09, `CM-011`, 이슈 #163) ──

/**
 * `PATCH /users/me` 본문(비밀번호 변경 부분). 지금 비밀번호(임시 비밀번호 포함)를 확인한 뒤 바꿉니다.
 * - 새 비밀번호가 지금 비밀번호와 같으면 400 `VALIDATION_FAILED`(`newPassword`/`same_as_current`)입니다. 임시 비밀번호와 같은 값을 받지 않는 규칙을 겸합니다.
 * - 지금 비밀번호가 틀리면 401 `AUTH_INVALID_CREDENTIALS`입니다.
 * - `refreshToken`: 이 기기의 갱신 토큰(본문 방식). 있으면(또는 쿠키가 있으면) 그 세션은 남기고 다른 기기의 갱신 토큰만 폐기합니다. 없으면 모두 폐기합니다. `[제안]`
 * 이름·전화번호 수정(`CM-060`, F-AUTH-07 `P2`)은 이 본문에 없습니다.
 */
export const PasswordChangeRequest = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: Password,
  refreshToken: z.string().min(1).nullish(),
});
export type PasswordChangeRequest = z.infer<typeof PasswordChangeRequest>;

/** `PATCH /users/me` 응답의 `data`. */
export const PasswordChangeResponse = z.looseObject({ mustChangePassword: z.literal(false) });
export type PasswordChangeResponse = z.infer<typeof PasswordChangeResponse>;

// ── 담당자 부재 (F-RCP-06, `P2`) ──
// 명세 02 F-RCP-06, 06장 2-1, 07장 `user_absences`(v0.12 `[제안]`, 부록 B 101번 G-06). 생활지원사·사회복지사만 부릅니다.
// 사용자당 진행 중이거나 예정인 부재는 1건입니다. 기간이 끝나면 자동으로 풀립니다(조회 때 서버 시각과 비교).
// 최대 기간은 정하지 않았습니다. 시각은 한국 시간 오프셋(`+09:00`)으로 주고받습니다.

/**
 * `PUT /users/me/absence` 본문. 이미 있는 부재는 이 값으로 바꿉니다.
 * - `endsAt`이 `startsAt`보다 앞서거나 같으면 400 `VALIDATION_FAILED`입니다(이 스키마가 막음).
 * - `endsAt`이 서버 시각보다 앞서면 400 `VALIDATION_FAILED`입니다(서버가 DB 시각으로 봄).
 */
export const UserAbsenceRequest = z
  .object({
    startsAt: DateTime,
    endsAt: DateTime,
  })
  .superRefine((value, ctx) => {
    if (Date.parse(value.startsAt) >= Date.parse(value.endsAt)) {
      ctx.addIssue({ code: "custom", path: ["endsAt"], message: "`endsAt`은 `startsAt`보다 뒤여야 합니다." });
    }
  });
export type UserAbsenceRequest = z.infer<typeof UserAbsenceRequest>;

/**
 * 진행 중이거나 예정인 부재 한 건. `GET`·`PUT /users/me/absence` 응답의 `data`와 배정 조회의 `absence`가 같이 씁니다.
 * `isActive`는 지금(서버 시각)이 `startsAt` 이후이고 `endsAt` 전인지입니다. 기기 시각으로 다시 재지 않습니다.
 */
export const UserAbsence = z.looseObject({
  startsAt: DateTime,
  endsAt: DateTime,
  isActive: z.boolean(),
});
export type UserAbsence = z.infer<typeof UserAbsence>;

/** `GET /users/me/absence` 응답의 `data`. 진행 중이거나 예정인 부재가 없으면(끝난 부재 포함) `null`. `DELETE`(200)의 `data`는 늘 `null`입니다. */
export const UserAbsenceResponse = UserAbsence.nullable();
export type UserAbsenceResponse = z.infer<typeof UserAbsenceResponse>;
