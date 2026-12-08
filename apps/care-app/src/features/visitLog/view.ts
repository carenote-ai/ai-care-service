// ST-050 안부확인 기록 보기의 줄 만들기 (명세 05장 `ST-050`, 04 F-VLOG-07).
import { PHONE_ONLY_FIELDS, VISIT_ONLY_FIELDS, type VisitLogDetail } from "@ai-care/contracts";
import { fieldLabel, formatFieldValue } from "./labels.js";

/**
 * 규칙 알림의 "미수신 2회 이상"(명세 04 F-VLOG-07 표). 알림 규칙(#187)의 값과 같아야 합니다.
 * `config/detection.yaml`에 이 값의 키가 없어 키를 지어내지 않고 상수로 둡니다(PR 본문 "확인이 필요한 점").
 */
export const MISSED_CALL_ALERT_COUNT = 2;

/** 규칙 알림에 걸린 값인가: 정서 "위기 언급", 미수신 2회 이상, 음성 이상(발음 어눌·반응 지연·기타). */
export function isRuleAlertValue(field: string, value: unknown): boolean {
  if (field === "emotion") return value === "CRISIS_MENTION";
  if (field === "missedCallCount") return typeof value === "number" && value >= MISSED_CALL_ALERT_COUNT;
  if (field === "voiceAbnormality") return value !== null && value !== undefined && value !== "NONE";
  return false;
}

export interface DetailRow {
  field: string;
  label: string;
  value: string | null;
  isAlert: boolean;
}

/** 시작·종료·메모를 뺀 항목 줄. 공통 항목 뒤에 제공 형태별 항목. 정의에 새 칸이 생기면 응답의 칸 순서대로 함께 나옵니다. */
export function detailRows(detail: VisitLogDetail): { common: DetailRow[]; typed: DetailRow[] } {
  const fields = detail.fields as Record<string, unknown>;
  const skip = new Set(["visitDate", "serviceType", "startTime", "endTime", "memo"]);
  const visitOnly = new Set<string>(VISIT_ONLY_FIELDS);
  const phoneOnly = new Set<string>(PHONE_ONLY_FIELDS);
  const type = detail.fields.serviceType;
  const row = (field: string): DetailRow => ({
    field,
    label: fieldLabel(field),
    value: formatFieldValue(field, fields[field]),
    isAlert: isRuleAlertValue(field, fields[field]),
  });
  const names = Object.keys(fields).filter((f) => !skip.has(f));
  return {
    common: names.filter((f) => !visitOnly.has(f) && !phoneOnly.has(f)).map(row),
    typed: names.filter((f) => (type === "VISIT" && visitOnly.has(f)) || (type === "PHONE" && phoneOnly.has(f))).map(row),
  };
}

/** `CW-021`에 나란히 보이는 요약(일자, 방문·전화, 시각, 입력 경로, 주요 항목. 명세 05장 `CW-021`). */
export const SUMMARY_FIELDS = ["health", "mealStatus", "medication", "emotion", "specialNote", "callResult"] as const;

export interface SummaryInput {
  fields: Record<string, unknown>;
  source: "FORM" | "PDF";
}

export function summaryRows({ fields, source }: SummaryInput): Array<{ label: string; value: string }> {
  const time = [fields.startTime, fields.endTime].map((v) => (typeof v === "string" && v !== "" ? v : "—")).join("~");
  // 두 기록의 줄이 맞도록 비어 있어도 줄을 둡니다.
  const main = SUMMARY_FIELDS.map((f) => ({
    label: fieldLabel(f),
    value: formatFieldValue(f, fields[f]) ?? "—",
  }));
  return [
    { label: "일자", value: formatFieldValue("visitDate", fields.visitDate) ?? "—" },
    { label: "제공 형태", value: formatFieldValue("serviceType", fields.serviceType) ?? "—" },
    { label: "시각", value: time },
    { label: "입력 경로", value: source === "PDF" ? "PDF" : "폼" },
    ...main,
  ];
}
