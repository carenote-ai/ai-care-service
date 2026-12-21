// 보호자 가입(`CM-021`) 입력값 검사와 오류 문구 (명세 02 F-AUTH-03, 05장 CM-021, 이슈 #119).
// 서버와 같은 규칙을 쓰려고 contracts의 요청 스키마(`GuardianSignupRequest`)로 검사합니다. 오류 문구에는 입력값을 넣지 않습니다.
import { CURRENT_TERMS_VERSION, GuardianInviteCode, GuardianSignupRequest } from "@ai-care/contracts";
import { ApiError, NetworkError } from "../../api/index.js";
import { LOGIN_ID_TAKEN_MESSAGE, PASSWORD_RULE } from "./form.js";

export interface GuardianFormValues {
  inviteCode: string;
  name: string;
  loginId: string;
  password: string;
  passwordConfirm: string;
  phone: string;
  relationship: string;
  isTermsAgreed: boolean;
  isPrivacyAgreed: boolean;
}

export type GuardianField = keyof GuardianFormValues;
export type GuardianFieldErrors = Partial<Record<GuardianField, string>>;

export const EMPTY_GUARDIAN_FORM: GuardianFormValues = {
  inviteCode: "",
  name: "",
  loginId: "",
  password: "",
  passwordConfirm: "",
  phone: "",
  relationship: "",
  isTermsAgreed: false,
  isPrivacyAgreed: false,
};

/** 화면에 보이는 순서. 오류가 난 첫 칸을 찾을 때도 씁니다. 첫 칸(초대 코드)만 1단계입니다. */
export const GUARDIAN_FIELD_ORDER: readonly GuardianField[] = [
  "inviteCode",
  "name",
  "loginId",
  "password",
  "passwordConfirm",
  "phone",
  "relationship",
  "isTermsAgreed",
  "isPrivacyAgreed",
];

export const INVITE_USED_MESSAGE = "이미 쓴 초대 코드입니다. 담당 사회복지사나 관리자에게 새 코드를 요청하세요.";
/** 만료·취소된 코드와 없는 코드. 서버가 셋을 구분해 알려 주지 않습니다(부록 B 342번). */
export const INVITE_UNUSABLE_MESSAGE = "쓸 수 없는 초대 코드입니다. 코드가 맞는지 확인하고, 맞으면 담당 사회복지사나 관리자에게 새 코드를 요청하세요.";

const FIELD_MESSAGES: Record<GuardianField, string> = {
  inviteCode: "초대 코드 12자를 그대로 입력해 주세요. 예: ABCD-EFGH-JKMN",
  name: "이름을 입력해 주세요.",
  loginId: "로그인 ID를 이메일 형식으로 입력해 주세요.",
  password: `비밀번호는 ${PASSWORD_RULE}`,
  passwordConfirm: "비밀번호가 서로 다릅니다.",
  phone: "전화번호를 입력해 주세요.",
  relationship: "어르신과의 관계를 입력해 주세요. 예: 자녀",
  isTermsAgreed: "서비스 이용 약관에 동의해야 가입할 수 있습니다.",
  isPrivacyAgreed: "개인정보 수집·이용에 동의해야 가입할 수 있습니다.",
};

function isField(name: string): name is GuardianField {
  return Object.hasOwn(FIELD_MESSAGES, name);
}

/** 1단계: 코드의 모양만 봅니다. 쓸 수 있는 코드인지는 제출할 때 서버가 봅니다(사전 확인 API 없음). */
export function inviteCodeErrorOf(input: string): string | undefined {
  if (input.trim() === "") return "초대 코드를 입력해 주세요.";
  return GuardianInviteCode.safeParse(input).success ? undefined : FIELD_MESSAGES.inviteCode;
}

export type GuardianValidation = { ok: true; body: GuardianSignupRequest } | { ok: false; errors: GuardianFieldErrors };

/** 화면 검사. 통과하면 서버에 보낼 본문을, 아니면 항목별 오류를 돌려줍니다. */
export function validateGuardianForm(values: GuardianFormValues): GuardianValidation {
  const { passwordConfirm, ...rest } = values;
  const errors: GuardianFieldErrors = {};
  const parsed = GuardianSignupRequest.safeParse({ ...rest, role: "GUARDIAN", loginId: values.loginId.trim(), termsVersion: CURRENT_TERMS_VERSION });
  for (const issue of parsed.success ? [] : parsed.error.issues) {
    const field = String(issue.path[0] ?? "");
    if (isField(field)) errors[field] ??= FIELD_MESSAGES[field];
  }
  if (values.loginId.trim() === "") errors.loginId = "로그인 ID를 입력해 주세요.";
  if (passwordConfirm !== values.password) errors.passwordConfirm = FIELD_MESSAGES.passwordConfirm;
  return parsed.success && Object.keys(errors).length === 0 ? { ok: true, body: parsed.data } : { ok: false, errors };
}

/** 서버 오류를 항목별 오류와 폼 위 안내로 나눕니다. 코드 오류는 초대 코드 칸(1단계)에 보입니다. */
export function guardianServerErrorOf(error: unknown): { fields: GuardianFieldErrors; message: string | null } {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "REGISTRATION_CODE_USED":
        return { fields: { inviteCode: INVITE_USED_MESSAGE }, message: null };
      case "REGISTRATION_CODE_EXPIRED":
        return { fields: { inviteCode: INVITE_UNUSABLE_MESSAGE }, message: null };
      case "USER_LOGIN_ID_TAKEN":
        return { fields: { loginId: LOGIN_ID_TAKEN_MESSAGE }, message: null };
      case "VALIDATION_FAILED": {
        const fields: GuardianFieldErrors = {};
        const list = (error.details as { fields?: Array<{ field?: unknown }> } | null)?.fields;
        for (const item of Array.isArray(list) ? list : []) {
          const field = typeof item.field === "string" ? item.field.split(".")[0]! : "";
          if (isField(field)) fields[field] = FIELD_MESSAGES[field];
        }
        return { fields, message: Object.keys(fields).length > 0 ? null : "입력값을 확인해 주세요." };
      }
    }
  }
  if (error instanceof NetworkError) return { fields: {}, message: "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요." };
  return { fields: {}, message: "가입하지 못했습니다. 잠시 뒤 다시 시도해 주세요." };
}
