// 보고서·안부확인 조회(`AD-063`)의 화면 글자. 값(코드)은 contracts가 기준이고 여기에는 글자만 둡니다.
// 담당자 앱(care-app)의 같은 이름표와 글자를 맞췄습니다. 앱끼리 코드를 가져다 쓰지 않아 따로 둡니다.
import type { AnomalyCode, ReportStatus, ReportType, VisitLogStatus } from "@ai-care/contracts";

export const REPORT_TYPE_LABEL: Record<ReportType, string> = { DAILY: "일일 리포트", INCIDENT: "사건 보고서" };

/** 표의 "상태" 칸. 전달 단계는 승인 뒤의 일이라 "승인됨"으로 보이고, 전달은 "전달 결과" 칸이 보입니다. */
export const REPORT_REVIEW_LABEL: Record<ReportStatus, string> = {
  GENERATING: "생성 중",
  PENDING_REVIEW: "검토 대기",
  APPROVED: "승인됨",
  REJECTED: "반려됨",
  DELIVERED: "승인됨",
  DELIVERY_FAILED: "승인됨",
};

/**
 * 표의 "전달 결과" 칸. 관리자에게는 전달 현황 API(`GET /reports/{id}/deliveries`, 사회복지사만)가 없어 보고서 상태로 보입니다.
 * 승인 전이면 "-"입니다. `APPROVED`는 일부(보호자 등)만 전달됐을 수도 있어 "전달 전"이 아니라 "전달 중"으로 보입니다(#1039).
 */
export const REPORT_DELIVERY_LABEL: Record<ReportStatus, string> = {
  GENERATING: "-",
  PENDING_REVIEW: "-",
  APPROVED: "전달 중",
  REJECTED: "-",
  DELIVERED: "전달 완료",
  DELIVERY_FAILED: "전달 실패",
};

export const ANOMALY_LABEL: Record<AnomalyCode, string> = {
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

export const VISIT_LOG_STATUS_LABEL: Record<VisitLogStatus, string> = {
  DRAFT: "확인 전",
  CONFIRMED: "확정",
  SUPERSEDED: "교체됨",
  CANCELLED: "취소됨",
};

/** 안부확인 칸 이름. 이름표가 없는 칸은 칸 이름을 그대로 보입니다(빠지지 않음). */
export const VISIT_LOG_FIELD_LABEL: Record<string, string> = {
  visitDate: "일자",
  startTime: "시작 시각",
  endTime: "종료 시각",
  serviceType: "제공 형태",
  health: "건강 컨디션",
  mealStatus: "식사",
  mealCount: "끼니 수",
  medication: "복약",
  emotion: "정서",
  specialNote: "특이사항",
  addressConfirmed: "주소 확인",
  memo: "메모",
  temperatureC: "체온",
  systolicBp: "수축기 혈압",
  diastolicBp: "이완기 혈압",
  fallRiskEnv: "낙상 위험 환경",
  fireHeating: "화기·난방",
  cameraStatus: "카메라(폰) 상태",
  callResult: "수신 여부",
  missedCallCount: "미수신 횟수",
  voiceAbnormality: "음성 이상",
};

const VISIT_LOG_UNIT: Record<string, string> = { mealCount: "끼", temperatureC: "℃", systolicBp: "mmHg", diastolicBp: "mmHg", missedCallCount: "회" };

export const VISIT_LOG_CHOICE_LABEL: Record<string, Record<string, string>> = {
  serviceType: { VISIT: "방문", PHONE: "전화" },
  health: { GOOD: "양호", CAUTION: "주의", ABNORMAL: "이상" },
  mealStatus: { CONFIRMED: "확인", SKIPPED: "거름", UNKNOWN: "확인 못 함" },
  medication: { TAKEN: "복용", MISSED: "누락", NOT_APPLICABLE: "해당 없음", UNKNOWN: "확인 못 함" },
  emotion: { STABLE: "안정", DEPRESSED_LONELY: "우울·고독", CRISIS_MENTION: "위기 언급" },
  specialNote: { NONE: "없음", PRESENT: "있음" },
  fallRiskEnv: { OK: "이상 없음", NEEDS_FIX: "개선 필요" },
  fireHeating: { OK: "이상 없음", ABNORMAL: "이상" },
  cameraStatus: { OK: "정상", MISALIGNED: "위치 틀어짐", POWER_ISSUE: "전원 문제" },
  callResult: { ANSWERED: "수신", MISSED: "미수신" },
  voiceAbnormality: { NONE: "없음", SLURRED: "발음 어눌", DELAYED: "반응 지연", OTHER: "기타" },
};

/** 안부확인 칸 값 하나를 화면 글자로. 비었으면 "-"입니다. */
export function visitLogValue(field: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "-";
  if (typeof value === "boolean") return value ? "예" : "아니오";
  if (typeof value === "string") return VISIT_LOG_CHOICE_LABEL[field]?.[value] ?? value;
  if (typeof value === "number") return `${value}${VISIT_LOG_UNIT[field] ?? ""}`;
  return String(value);
}

export const visitLogFieldLabel = (field: string): string => VISIT_LOG_FIELD_LABEL[field] ?? field;

/** 펼친 보고서 구성의 이름(`REPORT_SENSITIVE_SECTIONS`, 관리자 상세의 본문 구성). 이름표가 없으면 구성 이름을 그대로 보입니다. */
export const REPORT_SECTION_LABEL: Record<string, string> = {
  summaryLine: "한 줄 요약",
  meal: "식사",
  overallStatus: "전반 상태",
  activity: "활동",
  visitLogs: "안부확인",
  anomalies: "이상 소견",
  incidents: "사건",
  recommendations: "권고",
  summary: "요약",
  accident: "사고 내용",
  evidence: "감지 근거",
  judgement: "판단",
  result: "처리 결과",
  // 구성 안쪽 칸(관리자 본문 `adminContentOf`와 펼친 구성에 오는 이름)
  postureMinutes: "자세별 시간(분)",
  standing: "서 있음",
  sitting: "앉아 있음",
  lying: "누워 있음",
  absent: "자리 비움",
  byCamera: "카메라별",
  label: "카메라",
  activeMinutes: "활동 시간(분)",
  uptimePct: "가동률(%)",
  detectableMinutes: "감지 가능 시간(분)",
  hourly: "시간대별",
  hour: "시",
  activityIndex: "활동 지수",
  serviceName: "서비스",
  durationMin: "소요 시간(분)",
  workSummary: "업무 내용",
  displayNo: "사건 번호",
  type: "종류",
  status: "상태",
  handling: "처리",
  outcome: "처리 결과",
  at: "시각",
  detectedAt: "감지 시각",
  code: "항목",
  text: "내용",
  basis: "근거",
  refType: "근거 종류",
  accidentTypes: "사고 종류",
  place: "장소",
  occurredAt: "발생 시각",
  foundAt: "발견 시각",
  foundBy: "발견한 사람",
  cause: "원인",
  timeline: "경과",
  actions: "조치",
  hospital: "병원",
  guardianContactResult: "보호자 연락 결과",
  plan: "향후 계획",
  // 사건 보고서의 요약·감지 근거·처리 결과 안쪽 칸(`packages/shared`의 `incident-content.ts`가 만드는 이름)
  who: "누가",
  when: "언제",
  where: "어디서",
  what: "무엇을",
  how: "어떻게",
  why: "왜",
  score: "점수",
  verification: "서버 확인",
  features: "감지 특징",
  devices: "감지 기기",
  closedBy: "종료한 사람",
  closedAt: "종료 시각",
  testMark: "구분",
  falseAlarmReason: "오탐 사유",
};

/** 이상 소견이 가리키는 기록의 종류(`refType`) */
export const REF_TYPE_LABEL: Record<string, string> = { INCIDENT: "사건", VISIT_LOG: "안부확인" };
