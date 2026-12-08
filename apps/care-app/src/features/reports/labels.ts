import type { AnomalyCode, DailyReportContent, ReportStatus, ReportType, TextSource } from "@ai-care/contracts";

export const REPORT_TYPE_LABEL: Record<ReportType, string> = { DAILY: "일일 리포트", INCIDENT: "사건 보고서" };

export const REPORT_STATUS_LABEL: Record<ReportStatus, string> = {
  GENERATING: "생성 중",
  PENDING_REVIEW: "검토 대기",
  APPROVED: "승인됨",
  REJECTED: "반려됨",
  DELIVERED: "전달 완료",
  DELIVERY_FAILED: "전달 실패",
};

/** 문장 출처 표시(F-RPT-04 3번): `[자동]`·`[입력]`·`[AI]` */
export const SOURCE_LABEL: Record<TextSource, string> = { AUTO: "자동", INPUT: "입력", AI: "AI" };

/** 서버가 사유 문장을 주지 않았을 때(`text`가 `null`) 코드로 대신 보이는 말 */
export const ANOMALY_LABEL: Record<AnomalyCode, string> = {
  INCIDENT_TODAY: "오늘 사건이 있었습니다",
  HEALTH_ABNORMAL: "건강 상태 이상",
  MEDICATION_MISSED: "복약을 놓쳤습니다",
  MEAL_SKIPPED: "식사를 거르셨습니다",
  EMOTION_CONCERN: "정서 상태 확인 필요",
  CALL_UNANSWERED: "전화를 받지 않으셨습니다",
  VOICE_ABNORMAL: "목소리 이상",
  SPECIAL_NOTE: "특이사항 있음",
  LOW_UPTIME: "감지 시간이 부족합니다",
  AI_GENERATION_FAILED: "AI 생성 실패",
  LYING_DOUBLED: "누워 있는 시간이 늘었습니다",
};

type Status = DailyReportContent["overallStatus"];
const NO_RECORD_TEXT = "기록 없음";
const pick = <K extends string>(value: K | "NO_RECORD" | null, labels: Record<K, string>): string =>
  value === null || value === "NO_RECORD" ? NO_RECORD_TEXT : labels[value];

export const healthText = (v: Status["health"]) => pick(v, { GOOD: "양호", CAUTION: "주의", ABNORMAL: "이상" });
export const mealText = (v: Status["meal"]) => pick(v, { CONFIRMED: "드셨음", SKIPPED: "거르셨음", UNKNOWN: "확인 못 함" });
export const medicationText = (v: Status["medication"]) =>
  pick(v, { TAKEN: "복용", MISSED: "놓침", NOT_APPLICABLE: "해당 없음", UNKNOWN: "확인 못 함" });
export const emotionText = (v: Status["emotion"]) => pick(v, { STABLE: "안정", DEPRESSED_LONELY: "우울·외로움", CRISIS_MENTION: "위기 언급" });
