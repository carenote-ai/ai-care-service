import type { ActivationMissing } from "@ai-care/contracts";

// 운영 중 전환 조건의 화면 글 (명세 05장 `CW-010` 5번, `ST-040` 개요, 02 F-RCP-02 7번, 부록 B 356번 `[제안]`).

/** 체크리스트에 보이는 순서 */
export const ACTIVATION_ORDER: readonly ActivationMissing[] = ["ASSIGNMENT", "COLLECTION_CONSENT", "HEALTH_CONSENT", "ONLINE_DEVICE", "ALERT_UNREACHABLE"];

export const ACTIVATION_LABEL: Record<ActivationMissing, string> = {
  ASSIGNMENT: "1·2차와 사회복지사 배정",
  COLLECTION_CONSENT: "수집 동의",
  HEALTH_CONSENT: "건강정보 처리 동의",
  ONLINE_DEVICE: "감지 폰 켜짐",
  ALERT_UNREACHABLE: "1·2차 알림 수신",
};

/** 빠진 조건의 할 일 한 줄 */
export const ACTIVATION_TODO: Record<ActivationMissing, string> = {
  ASSIGNMENT: "담당자 배정이 필요합니다",
  COLLECTION_CONSENT: "수집 동의를 받아야 합니다",
  HEALTH_CONSENT: "건강정보 처리 동의를 받아야 합니다",
  ONLINE_DEVICE: "감지 폰을 켜 주세요",
  ALERT_UNREACHABLE: "알림을 받을 수 있게 해 주세요",
};

/** 홈 줄에 보이는 첫 할 일(짧은 말) */
export const ACTIVATION_FIRST_TODO: Record<ActivationMissing, string> = {
  ASSIGNMENT: "담당자 배정",
  COLLECTION_CONSENT: "수집 동의",
  HEALTH_CONSENT: "건강정보 동의",
  ONLINE_DEVICE: "감지 폰 등록",
  ALERT_UNREACHABLE: "알림 권한",
};

/** 못 채운 조건을 체크리스트 순서로 정렬합니다. */
export function sortMissing(missing: readonly ActivationMissing[]): ActivationMissing[] {
  return ACTIVATION_ORDER.filter((key) => missing.includes(key));
}
