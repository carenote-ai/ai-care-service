import type {
  AnomalyCode,
  DailyReportContent,
  IncidentHandling,
  IncidentOutcome,
  IncidentStatus,
  IncidentType,
  ReportDetail,
  ReportStatus,
  ReportType,
  TextSource, TimelineKind } from "@ai-care/contracts";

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

/** 위쪽 띠(이상 소견)에서 코드별로 묶을 때 쓰는 짧은 이름. "당일 사건 7건"처럼 건수를 붙입니다. */
export const ANOMALY_SHORT_LABEL: Record<AnomalyCode, string> = {
  INCIDENT_TODAY: "당일 사건",
  HEALTH_ABNORMAL: "건강 이상",
  MEDICATION_MISSED: "복약 누락",
  MEAL_SKIPPED: "식사 거름",
  EMOTION_CONCERN: "정서 주의",
  CALL_UNANSWERED: "전화 미수신",
  VOICE_ABNORMAL: "음성 이상",
  SPECIAL_NOTE: "특이사항",
  LOW_UPTIME: "감지 시간 부족",
  AI_GENERATION_FAILED: "AI 생성 실패",
  LYING_DOUBLED: "누움 시간 증가",
};

/** 이상 소견 사유를 코드별로 묶어 한 줄씩. 처음 나온 순서를 지키고, "AI 생성 실패"는 건수 없이 둡니다. */
export function anomalyReasonLines(reasons: ReportDetail["anomalyReasons"]): string[] {
  const counts = new Map<AnomalyCode, number>();
  for (const reason of reasons) counts.set(reason.code, (counts.get(reason.code) ?? 0) + 1);
  return [...counts].map(([code, n]) => (code === "AI_GENERATION_FAILED" ? ANOMALY_SHORT_LABEL[code] : `${ANOMALY_SHORT_LABEL[code]} ${n}건`));
}

/** 사건 줄을 만들기 전의 옛 보고서가 사건마다 넣은 문장 */
export const LEGACY_INCIDENT_TEXT = "당일 사건이 있었습니다.";

/**
 * "이상 징후" 카드의 줄. 옛 보고서의 사건 문장(`LEGACY_INCIDENT_TEXT`)만 한 줄로 묶고 "(n건)"을 붙입니다.
 * 새 사건 줄은 같은 분·같은 상태라 문장이 같아도 사건마다 따로 보입니다.
 */
export function anomalyCardLines(anomalies: DailyReportContent["anomalies"]): string[] {
  const lines: Array<{ text: string; n: number; isLegacy: boolean }> = [];
  for (const a of anomalies) {
    const text = a.text === "" ? ANOMALY_LABEL[a.code] : a.text;
    const isLegacy = a.code === "INCIDENT_TODAY" && text === LEGACY_INCIDENT_TEXT;
    const found = isLegacy ? lines.find((line) => line.isLegacy) : undefined;
    if (found) found.n += 1;
    else lines.push({ text, n: 1, isLegacy });
  }
  return lines.map((line) => (line.n > 1 ? `${line.text} (${line.n}건)` : line.text));
}

// 일일 리포트의 사건 문구. 서버(`packages/shared/src/reports/incident-handling.ts`)가 문장을 만들 때 쓰는 문구와 같게 둡니다.
export const REPORT_INCIDENT_TYPE_LABEL: Record<IncidentType, string> = {
  FALL: "낙상 의심",
  HELP_REQUEST: "도움 요청",
  LYING_LONG: "장시간 누움",
};

// 상태 문구는 보고서용이라 사건 목록(`ST-030`)과 다릅니다.
export const REPORT_INCIDENT_STATUS_LABEL: Record<IncidentStatus, string> = {
  NOTIFYING_1ST: "진행 중",
  NOTIFYING_2ND: "진행 중",
  RECOVERY_PENDING: "진행 중",
  ESCALATED_119: "119 신고됨",
  RESOLVED: "조치 완료",
  DISMISSED: "오탐 종료",
};

export const INCIDENT_HANDLING_LABEL: Record<IncidentHandling, string> = {
  ON_SITE: "현장 대응",
  FALSE_ALARM: "오탐 처리",
  CALL_119_MANUAL: "담당자 119 신고",
  CALL_119_NO_RESPONSE: "담당자 무응답으로 자동 신고",
  CALL_119_UNOBSERVED: "상태 확인 불가로 자동 신고",
  CALL_119_HELP_REQUEST: "도움 요청으로 자동 신고",
  RECOVERED: "회복 확인",
  PENDING: "조치 전",
};

export const REPORT_OUTCOME_LABEL: Record<IncidentOutcome, string> = { REAL_FALL: "실제 낙상", FALSE_ALARM: "오탐", OTHER: "기타" };

type Status = DailyReportContent["overallStatus"];
const NO_RECORD_TEXT = "기록 없음";
const pick = <K extends string>(value: K | "NO_RECORD" | null, labels: Record<K, string>): string =>
  value === null || value === "NO_RECORD" ? NO_RECORD_TEXT : labels[value];

export const healthText = (v: Status["health"]) => pick(v, { GOOD: "양호", CAUTION: "주의", ABNORMAL: "이상" });
export const mealText = (v: Status["meal"]) => pick(v, { CONFIRMED: "드셨음", SKIPPED: "거르셨음", UNKNOWN: "확인 못 함" });
export const medicationText = (v: Status["medication"]) =>
  pick(v, { TAKEN: "복용", MISSED: "놓침", NOT_APPLICABLE: "해당 없음", UNKNOWN: "확인 못 함" });
export const emotionText = (v: Status["emotion"]) => pick(v, { STABLE: "안정", DEPRESSED_LONELY: "우울·외로움", CRISIS_MENTION: "위기 언급" });

/** 활동 값의 문구는 명세에 없습니다. 시드·계약 시험에서 쓰는 `NORMAL`만 추천값("평소와 같음")으로 바꾸고, 목록에 없는 값은 영어 코드를 보이지 않도록 "확인 필요"로 둡니다. */
const ACTIVITY_LABEL: Record<string, string> = { NORMAL: "평소와 같음" };
export const UNKNOWN_ACTIVITY_TEXT = "확인 필요";
export const activityText = (v: Status["activity"] | null): string =>
  v === null || v === "NO_RECORD" ? NO_RECORD_TEXT : (ACTIVITY_LABEL[v] ?? UNKNOWN_ACTIVITY_TEXT);

/** 알림 받는 사람의 역할 이름(타임라인 알림 줄에 붙임) */
export const RECEIVER_ROLE_LABEL: Record<string, string> = { CARE_WORKER: "생활지원사", SOCIAL_WORKER: "사회복지사", GUARDIAN: "보호자", ADMIN: "관리자" };

/** 타임라인 줄 이름(`SW-031` 근거). */
export const TIMELINE_LABEL: Record<TimelineKind, string> = {
  DETECTED: "감지",
  LATE_RECORD: "늦게 도착한 기록",
  PUSH_SENT: "알림 발송",
  PUSH_DELIVERED: "알림 도착",
  PUSH_READ: "알림 열람",
  PUSH_FAILED: "알림 실패",
  STEP_CHANGED: "단계 변경",
  RECHECK: "재확인",
  UNOBSERVED: "상태 확인 불가",
  CALL_HOLD: "신고 보류",
  RECOVERED: "회복 확인",
  RESUMED: "다시 알림",
  HELP_REQUESTED: "도움 요청",
  SELF_CHECK: "본인 확인",
  ESCALATED_119: "119 신고",
  CALL_ACCEPTED: "119 접수",
  CALL_FAILED: "119 접수 실패",
  ACTION: "담당자 조치",
  CONTACT_VIEW_EXTENDED: "열람 연장",
  DISPATCH_CHECK: "도착 확인",
  CLOSE_CHECK: "종료 뒤 확인",
  OUTCOME: "결과 분류",
  NOTE: "메모",
  CLOSED: "종료",
};

/** 재확인 결과 코드(`incident_events.detail.result`) → 글 */
export const RECHECK_RESULT_LABEL: Record<string, string> = { DANGER_PERSISTS: "위험 지속", RECOVERED: "회복", UNKNOWN: "판정 불가" };

/** 미리 보기의 "확인 필요"(위기 언급을 보호자에게는 이렇게만 보냄) */
export const guardianEmotionText = (v: string | null): string => (v === "NEEDS_CHECK" ? UNKNOWN_ACTIVITY_TEXT : emotionText(v as Parameters<typeof emotionText>[0]));
