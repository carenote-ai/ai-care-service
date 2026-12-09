// 대상자 화면(`AD-040`~`AD-042`, 이슈 #91)이 함께 쓰는 문구와 날짜 변환. 문구는 명세 01장 4-4의 한국어 이름과 02 F-RCP-02 표입니다.
import type { ActivationMissing, BenefitType, CareGroup, RecipientStatus, Role } from "@ai-care/contracts";
import type { BadgeTone } from "@ai-care/ui";

export const RECIPIENT_STATUS: Record<RecipientStatus, { label: string; tone: BadgeTone }> = {
  ACTIVE: { label: "운영 중", tone: "information" },
  PREPARING: { label: "등록 중", tone: "warning" },
  INACTIVE: { label: "중지", tone: "gray" },
};

export const CARE_GROUP: Record<CareGroup, string> = { INTENSIVE: "중점", GENERAL: "일반", POST_DISCHARGE: "퇴원후" };

export const BENEFIT_TYPE: Record<BenefitType, string> = { BASIC: "기초", NEAR_POOR: "차상위", GENERAL: "일반" };

/** 성별 값은 서버 시드·care-app과 같은 `F`·`M`입니다(care-app `genderLabel`). */
export const GENDER: Record<string, string> = { F: "여성", M: "남성" };

export function genderLabel(gender: string): string {
  return GENDER[gender] ?? gender;
}

export const STAFF_ROLE: Partial<Record<Role, string>> = { CARE_WORKER: "생활지원사", SOCIAL_WORKER: "사회복지사" };

export function roleLabel(role: Role): string {
  return STAFF_ROLE[role] ?? role;
}

/** 서버가 돌려준 "운영 중으로 바꿀 수 없는 이유"(409 `RECIPIENT_ACTIVATION_NOT_READY`의 `details.missing`)의 문구 */
export const ACTIVATION_MISSING: Record<ActivationMissing, string> = {
  ASSIGNMENT: "1·2차 담당자와 사회복지사 배정",
  ALERT_UNREACHABLE: "1·2차 담당자의 긴급 알림 수신 가능",
  ONLINE_DEVICE: "켜져 있는(온라인) 감지 폰 1대 이상",
  COLLECTION_CONSENT: "수집 동의",
  HEALTH_CONSENT: "건강정보 처리 동의",
};

/**
 * 오프셋을 붙인 시각을 한국 날짜 `YYYY-MM-DD`로 바꿉니다(날짜 입력칸의 값). 잘못된 값이면 빈 문자열.
 * 동의일은 서버가 시각으로 받으므로 화면은 날짜만 고르고 한국 자정으로 보냅니다(`kstMidnight`).
 */
export function kstDateOf(iso: string | null): string {
  if (!iso) return "";
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return "";
  return new Date(time + 9 * 3_600_000).toISOString().slice(0, 10);
}

/** 날짜 `YYYY-MM-DD` → 그날 한국 자정 `YYYY-MM-DDT00:00:00+09:00` */
export function kstMidnight(date: string): string {
  return `${date}T00:00:00+09:00`;
}

/** 400 `VALIDATION_FAILED`의 사유 코드(zod 문제 코드 또는 서버의 사유) → 화면 문구 */
export function fieldReasonText(reason: string, isEmpty: boolean): string {
  // 서버가 이유를 따로 정한 코드는 칸이 비었는지보다 먼저 봅니다(비운 것 자체가 거절 이유인 경우).
  if (reason === "withdrawal_not_supported") return "운영을 시작한 대상자의 동의 철회는 아직 지원하지 않습니다. 동의일을 비우지 마세요.";
  if (isEmpty) return "필수 항목입니다.";
  switch (reason) {
    case "too_big":
      return "입력할 수 있는 길이를 넘었습니다.";
    case "not_found":
      return "없는 항목입니다. 다시 골라 주세요.";
    case "invalid_type":
    case "too_small":
      return "필수 항목입니다.";
    default:
      return "형식을 확인해 주세요.";
  }
}
