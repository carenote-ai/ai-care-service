// 담당자 가입(`CM-020`)·재신청(`CM-030`) 입력값 검사와 오류 문구 (명세 02 F-AUTH-01·02, 05장 CM-020).
// 화면 검사는 서버와 같은 규칙을 쓰려고 contracts의 요청 스키마(`StaffSignupRequest`·`ReapplicationRequest`)로 합니다.
// 화면에만 있는 검사는 "비밀번호 확인"이 비밀번호와 같은지 하나입니다. 오류 문구에는 입력값을 넣지 않습니다.
import {
  CURRENT_TERMS_VERSION,
  ReapplicationRequest,
  StaffSignupRequest,
  type AgencyOption,
  type Role,
  type StaffRole,
} from "@ai-care/contracts";
import { ApiError, NetworkError, type Me } from "../../api/index.js";

export type SignupMode = "signup" | "reapply";

export interface SignupFormValues {
  name: string;
  loginId: string;
  password: string;
  passwordConfirm: string;
  phone: string;
  role: StaffRole | null;
  agencyId: string;
  isTermsAgreed: boolean;
  isPrivacyAgreed: boolean;
}

export type SignupField = keyof SignupFormValues;
export type FieldErrors = Partial<Record<SignupField, string>>;

export const EMPTY_SIGNUP_FORM: SignupFormValues = {
  name: "",
  loginId: "",
  password: "",
  passwordConfirm: "",
  phone: "",
  role: null,
  agencyId: "",
  isTermsAgreed: false,
  isPrivacyAgreed: false,
};

/** 신청 역할 선택지. 관리자·보호자는 고를 수 없습니다(결정1126 3-1, 이슈 #87 하지 말 것). */
export const STAFF_ROLE_OPTIONS: ReadonlyArray<{ value: StaffRole; label: string }> = [
  { value: "CARE_WORKER", label: "생활지원사" },
  { value: "SOCIAL_WORKER", label: "사회복지사" },
];

export const PASSWORD_RULE = "8자 이상, 영문과 숫자를 모두 넣어 주세요.";
export const LOGIN_ID_TAKEN_MESSAGE = "이미 사용 중인 로그인 ID입니다";

/** 항목별 오류 문구. 서버의 `VALIDATION_FAILED` 필드 이름도 같은 표로 바꿉니다. */
const FIELD_MESSAGES: Record<SignupField, string> = {
  name: "이름을 입력해 주세요.",
  loginId: "로그인 ID를 이메일 형식으로 입력해 주세요.",
  password: `비밀번호는 ${PASSWORD_RULE}`,
  passwordConfirm: "비밀번호가 서로 다릅니다.",
  phone: "전화번호를 입력해 주세요.",
  role: "신청 역할을 골라 주세요.",
  agencyId: "소속 기관을 골라 주세요.",
  isTermsAgreed: "서비스 이용 약관에 동의해야 가입할 수 있습니다.",
  isPrivacyAgreed: "개인정보 수집·이용에 동의해야 가입할 수 있습니다.",
};

const FIELDS = new Set<string>(Object.keys(FIELD_MESSAGES));
function isField(name: string): name is SignupField {
  return FIELDS.has(name);
}

/** 서버에 보낼 본문. 화면 값의 앞뒤 공백 정리와 형식 검사는 contracts 스키마가 합니다. */
function bodyOf(values: SignupFormValues, mode: SignupMode): Record<string, unknown> {
  const common = {
    name: values.name,
    phone: values.phone,
    role: values.role ?? undefined,
    agencyId: values.agencyId,
    termsVersion: CURRENT_TERMS_VERSION,
    isTermsAgreed: values.isTermsAgreed,
    isPrivacyAgreed: values.isPrivacyAgreed,
  };
  return mode === "signup" ? { loginId: values.loginId.trim(), password: values.password, ...common } : common;
}

export type ValidationResult =
  | { ok: true; signup: StaffSignupRequest; reapply: null }
  | { ok: true; signup: null; reapply: ReapplicationRequest }
  | { ok: false; errors: FieldErrors };

/** 화면 검사. 통과하면 서버에 보낼 본문을, 아니면 항목별 오류를 돌려줍니다. */
export function validateSignupForm(values: SignupFormValues, mode: SignupMode): ValidationResult {
  const errors: FieldErrors = {};
  const body = bodyOf(values, mode);
  const parsed = mode === "signup" ? StaffSignupRequest.safeParse(body) : ReapplicationRequest.safeParse(body);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = String(issue.path[0] ?? "");
      if (isField(field) && errors[field] === undefined) errors[field] = FIELD_MESSAGES[field];
    }
  }
  if (mode === "signup" && values.loginId.trim() === "") errors.loginId = "로그인 ID를 입력해 주세요.";
  if (mode === "signup" && values.passwordConfirm !== values.password) errors.passwordConfirm = FIELD_MESSAGES.passwordConfirm;
  if (Object.keys(errors).length > 0 || !parsed.success) return { ok: false, errors };
  return mode === "signup"
    ? { ok: true, signup: parsed.data as StaffSignupRequest, reapply: null }
    : { ok: true, signup: null, reapply: parsed.data as ReapplicationRequest };
}

/** 서버 오류를 항목별 오류와 폼 위 안내로 나눕니다(05장 CM-020 "항목별 오류를 입력칸 아래에"). */
export function serverErrorOf(error: unknown): { fields: FieldErrors; message: string | null } {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "USER_LOGIN_ID_TAKEN":
        return { fields: { loginId: LOGIN_ID_TAKEN_MESSAGE }, message: null };
      case "VALIDATION_FAILED": {
        const fields: FieldErrors = {};
        const list = (error.details as { fields?: Array<{ field?: unknown; reason?: unknown }> } | null)?.fields;
        for (const item of Array.isArray(list) ? list : []) {
          const field = typeof item.field === "string" ? item.field.split(".")[0]! : "";
          if (!isField(field) || fields[field] !== undefined) continue;
          fields[field] = field === "agencyId" && item.reason === "not_found" ? "소속 기관을 다시 골라 주세요." : FIELD_MESSAGES[field];
        }
        return { fields, message: Object.keys(fields).length > 0 ? null : "입력값을 확인해 주세요." };
      }
      case "USER_STATUS_CONFLICT":
        return { fields: {}, message: "이미 처리된 가입 신청입니다. 화면을 새로 고쳐 주세요." };
      default:
        return { fields: {}, message: "가입 신청을 보내지 못했습니다. 잠시 뒤 다시 시도해 주세요." };
    }
  }
  if (error instanceof NetworkError) return { fields: {}, message: "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요." };
  return { fields: {}, message: "가입 신청을 보내지 못했습니다. 잠시 뒤 다시 시도해 주세요." };
}

function isStaffRole(role: Role): role is StaffRole {
  return role === "CARE_WORKER" || role === "SOCIAL_WORKER";
}

/**
 * 재신청 폼의 처음 값. `GET /users/me`에 있는 이름·신청 역할·소속 기관 이름으로 채웁니다.
 * 전화번호는 내 정보 응답에 없어 다시 입력합니다. 같은 이름의 기관이 여럿이면 기관은 비워 둡니다. 동의는 다시 받습니다.
 */
export function reapplyInitialValues(me: Me, agencies: readonly AgencyOption[]): SignupFormValues {
  const sameName = agencies.filter((a) => me.agencyName !== null && a.name === me.agencyName);
  return {
    ...EMPTY_SIGNUP_FORM,
    name: me.name,
    role: isStaffRole(me.role) ? me.role : null,
    agencyId: sameName.length === 1 ? sameName[0]!.id : "",
  };
}
