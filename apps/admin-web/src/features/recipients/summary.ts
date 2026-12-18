// `AD-042` 대상자 상세가 화면 상태에 두는 필드(허용 목록).
// 관리자 상세 응답(`RecipientAdminDetail`)에는 상세 주소·전화번호·비상연락망·생활환경·기저질환·수급여부가 함께 오지만,
// 관리자는 이 항목을 대상자 등록·수정(`AD-041`)에서만 봅니다(명세 01장 3). 그래서 응답을 받자마자 아래 필드만 남깁니다.
import type { RecipientAdminDetail } from "@ai-care/contracts";

const SUMMARY_FIELDS = [
  "id",
  "recipientCode",
  "name",
  "status",
  "birthDate",
  "gender",
  "addressRegion",
  "agencyId",
  "careGroup",
  "isSpecializedSupport",
  "serviceStartDate",
  "sleepStart",
  "sleepEnd",
  "collectionConsentedAt",
  "healthConsentedAt",
  "liveVideoConsentedAt",
  "isGuardianAlertEnabled",
  "onlineDeviceCount",
  // 잘못된 자동 신고 경고(F-INC-04 6번, #677). 경고 여부는 서버가 설정 기준값으로 정해 줍니다.
  "falseAutoCallCount",
  "isFalseAutoCallWarning",
] as const satisfies readonly (keyof RecipientAdminDetail)[];

export type RecipientSummary = Pick<RecipientAdminDetail, (typeof SUMMARY_FIELDS)[number]>;

export function summaryOf(detail: RecipientAdminDetail): RecipientSummary {
  return Object.fromEntries(SUMMARY_FIELDS.map((key) => [key, detail[key]])) as RecipientSummary;
}
