// `AD-042` "운영 중으로 바꾸기" 버튼의 조건(명세 05장 9, 부록 B 152번).
// 판정의 기준은 서버(`packages/shared/src/recipients/activation.ts`의 `evaluateActivation`)이고, 화면은 버튼을 막고 빠진 조건을 미리 보이려고
// 같은 규칙을 화면 값(대상자 상세·배정 조회)으로 따라 셉니다. 서버가 409 `RECIPIENT_ACTIVATION_NOT_READY`로 다르게 답하면 서버 답을 보입니다.
// `packages/shared`는 DB 코드를 함께 묶어 admin-web이 가져오지 않습니다.
import type { RecipientAdminDetail, RecipientAssignment } from "@ai-care/contracts";

/** 화면이 보이는 조건 하나. 이슈 #91 할 일 4의 순서입니다. */
export type ActivationCondition = "PRIORITY_ASSIGNED" | "PRIORITY_REACHABLE" | "SOCIAL_WORKER" | "ONLINE_DEVICE" | "COLLECTION_CONSENT" | "HEALTH_CONSENT";

export const ACTIVATION_CONDITION_LABEL: Record<ActivationCondition, string> = {
  PRIORITY_ASSIGNED: "1·2차 담당자 배정",
  PRIORITY_REACHABLE: "1·2차 담당자의 긴급 알림 수신 가능",
  SOCIAL_WORKER: "사회복지사 배정",
  ONLINE_DEVICE: "켜져 있는(온라인) 감지 폰 1대 이상",
  COLLECTION_CONSENT: "수집 동의",
  HEALTH_CONSENT: "건강정보 처리 동의",
};

/** 빠진 조건을 이슈의 순서대로 돌려줍니다. 비어 있으면 운영 중으로 바꿀 수 있습니다. */
export function missingActivationConditions(
  recipient: Pick<RecipientAdminDetail, "onlineDeviceCount" | "collectionConsentedAt" | "healthConsentedAt">,
  assignments: readonly Pick<RecipientAssignment, "userId" | "role" | "alertPriority" | "isAlertReachable">[],
): ActivationCondition[] {
  const primary = assignments.find((a) => a.alertPriority === 1);
  const secondary = assignments.find((a) => a.alertPriority === 2);
  const missing: ActivationCondition[] = [];
  if (!primary || !secondary || primary.userId === secondary.userId) missing.push("PRIORITY_ASSIGNED");
  if ((primary && !primary.isAlertReachable) || (secondary && !secondary.isAlertReachable)) missing.push("PRIORITY_REACHABLE");
  if (!assignments.some((a) => a.role === "SOCIAL_WORKER")) missing.push("SOCIAL_WORKER");
  if (recipient.onlineDeviceCount < 1) missing.push("ONLINE_DEVICE");
  if (recipient.collectionConsentedAt === null) missing.push("COLLECTION_CONSENT");
  if (recipient.healthConsentedAt === null) missing.push("HEALTH_CONSENT");
  return missing;
}
