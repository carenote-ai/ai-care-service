// 안부확인 항목의 화면 이름과 선택지 이름 (명세 04장 F-VLOG-01 표). 값(코드)은 contracts 정의가 기준이고, 여기에는 화면 글자만 둡니다.
// 정의에 새 칸이 생겼는데 여기에 이름이 없으면 칸 이름(영문)을 그대로 보여 줍니다. 칸이 빠지지는 않습니다.

export const FIELD_LABELS: Record<string, string> = {
  recipientId: "대상자",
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
  addressConfirmed: "주소가 맞습니까",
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

/** 숫자 칸의 단위 */
export const FIELD_UNITS: Record<string, string> = {
  mealCount: "끼",
  temperatureC: "℃",
  systolicBp: "mmHg",
  diastolicBp: "mmHg",
  missedCallCount: "회",
};

export const CHOICE_LABELS: Record<string, Record<string, string>> = {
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

/** 예·아니오 칸(불리언)의 이름 */
export const BOOLEAN_LABELS = { true: "예", false: "아니오" } as const;

export const STATUS_LABELS: Record<string, string> = {
  DRAFT: "확인 전",
  CONFIRMED: "확정",
  SUPERSEDED: "교체됨",
  CANCELLED: "취소됨",
};

export const SOURCE_LABELS: Record<string, string> = { FORM: "폼", PDF: "PDF" };

export const fieldLabel = (field: string): string => FIELD_LABELS[field] ?? field;

const isBlank = (value: unknown) => value === null || value === undefined || value === "";

/** 값 하나를 화면 글자로. 비었으면 `null`. */
export function formatFieldValue(field: string, value: unknown): string | null {
  if (isBlank(value)) return null;
  if (typeof value === "boolean") return BOOLEAN_LABELS[String(value) as "true" | "false"];
  const choice = CHOICE_LABELS[field]?.[String(value)];
  if (choice) return choice;
  const unit = FIELD_UNITS[field];
  return unit ? `${value}${unit}` : String(value);
}
