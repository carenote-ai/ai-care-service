// 사회복지사의 대상자 목록·등록·수정(`SW-050`·`SW-051`, 이슈 #485)이 쓰는 문구와 날짜 변환.
// 문구는 관리자 `AD-040`·`AD-041`과 같습니다(명세 01장 4-4의 한국어 이름, 02 F-RCP-02 표).
import type { BenefitType, CareGroup, RecipientStatus } from "@ai-care/contracts";
import type { BadgeTone } from "@ai-care/ui";

export const RECIPIENT_STATUS: Record<RecipientStatus, { label: string; tone: BadgeTone }> = {
  ACTIVE: { label: "운영 중", tone: "information" },
  PREPARING: { label: "등록 중", tone: "warning" },
  INACTIVE: { label: "중지", tone: "gray" },
};

export const BENEFIT_TYPE: Record<BenefitType, string> = { BASIC: "기초", NEAR_POOR: "차상위", GENERAL: "일반" };

export const CARE_GROUP: Record<CareGroup, string> = { INTENSIVE: "중점", GENERAL: "일반", POST_DISCHARGE: "퇴원후" };

/** 성별 값은 서버 시드·관리자 웹과 같은 `F`·`M`입니다. */
export const GENDER: Record<string, string> = { F: "여성", M: "남성" };

/** 오프셋을 붙인 시각 → 한국 날짜 `YYYY-MM-DD`(날짜 입력칸의 값). 잘못된 값이면 빈 문자열. */
export function kstDateOf(iso: string | null): string {
  if (!iso) return "";
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return "";
  return new Date(time + 9 * 3_600_000).toISOString().slice(0, 10);
}

/** 지금의 한국 날짜 `YYYY-MM-DD`. 등록 화면의 서비스 개시일·동의일 기본값입니다(05장 SW-051, 부록 B 356번 `[제안]`). */
export function kstToday(now: Date = new Date()): string {
  return kstDateOf(now.toISOString());
}

/** 날짜 `YYYY-MM-DD` → 그날 한국 자정 `YYYY-MM-DDT00:00:00+09:00` */
export function kstMidnight(date: string): string {
  return `${date}T00:00:00+09:00`;
}

/** 400 `VALIDATION_FAILED`의 사유 코드(zod 문제 코드 또는 서버의 사유) → 화면 문구 */
export function fieldReasonText(reason: string, isEmpty: boolean): string {
  if (reason === "withdrawal_not_supported") return "운영을 시작한 대상자의 동의 철회는 아직 지원하지 않습니다. 동의일을 비우지 마세요.";
  if (isEmpty) return "필수 항목입니다.";
  switch (reason) {
    case "too_big":
      return "입력할 수 있는 길이를 넘었습니다.";
    case "invalid_type":
    case "too_small":
      return "필수 항목입니다.";
    default:
      return "형식을 확인해 주세요.";
  }
}
