// CW-031 추출 결과를 항목 이름·값 목록으로 바꿉니다(중간발표 범위: 읽기만, 고치기는 #138 폼 뒤).
// 항목 이름·선택지 이름·필수 조건은 명세 04장 F-VLOG-01 표를 따릅니다.
import type { DocumentDetailResponse, ExtractedVisitLogFields, VisitLogFieldName } from "@ai-care/contracts";
import { ApiError } from "../../api/index.js";
import { CHOICE_LABELS } from "../visitLog/labels.js";

/** 화면에 보이는 항목 순서와 이름. 대상자·작성자 이름은 서버가 채운 값이라 대상자 줄 하나로만 보입니다. */
const FIELD_ORDER: ReadonlyArray<{ field: VisitLogFieldName; label: string; only?: "VISIT" | "PHONE"; unit?: string }> = [
  { field: "visitDate", label: "일자" },
  { field: "startTime", label: "시작 시각" },
  { field: "endTime", label: "종료 시각" },
  { field: "serviceType", label: "제공 형태" },
  { field: "health", label: "건강 컨디션" },
  { field: "mealStatus", label: "식사" },
  { field: "mealCount", label: "끼니 수", unit: "끼" },
  { field: "medication", label: "복약" },
  { field: "emotion", label: "정서" },
  { field: "specialNote", label: "특이사항" },
  { field: "memo", label: "메모" },
  { field: "temperatureC", label: "체온", only: "VISIT", unit: "℃" },
  { field: "systolicBp", label: "수축기 혈압", only: "VISIT" },
  { field: "diastolicBp", label: "이완기 혈압", only: "VISIT" },
  { field: "fallRiskEnv", label: "낙상 위험 환경", only: "VISIT" },
  { field: "fireHeating", label: "화기·난방", only: "VISIT" },
  { field: "cameraStatus", label: "카메라(폰) 상태", only: "VISIT" },
  { field: "callResult", label: "수신 여부", only: "PHONE" },
  { field: "missedCallCount", label: "미수신 횟수", only: "PHONE", unit: "회" },
  { field: "voiceAbnormality", label: "음성 이상", only: "PHONE" },
];

const isBlank = (value: unknown) => value === null || value === undefined || value === "";

/**
 * 비어 있으면 확인 완료할 수 없는 항목(명세 04 F-VLOG-01). 서버도 같은 정의로 다시 검증합니다.
 * - 전화에서 "미수신"이면 건강·식사·복약·정서는 비워 둘 수 있습니다.
 * - "이상"·"특이사항 있음"이면 메모, 식사 "확인"이면 끼니 수, 전화면 수신 여부, 미수신이면 미수신 횟수가 필요합니다.
 */
export function requiredMissing(fields: ExtractedVisitLogFields): VisitLogFieldName[] {
  const missing: VisitLogFieldName[] = [];
  const need = (field: VisitLogFieldName) => {
    if (isBlank(fields[field])) missing.push(field);
  };
  need("visitDate");
  need("startTime");
  need("endTime");
  need("serviceType");
  const isMissedCall = fields.serviceType === "PHONE" && fields.callResult === "MISSED";
  if (!isMissedCall) {
    need("health");
    need("mealStatus");
    need("medication");
    need("emotion");
  }
  need("specialNote");
  if (fields.mealStatus === "CONFIRMED") need("mealCount");
  if (fields.health === "ABNORMAL" || fields.specialNote === "PRESENT") need("memo");
  if (fields.serviceType === "PHONE") {
    need("callResult");
    if (fields.callResult === "MISSED") need("missedCallCount");
  }
  return missing;
}

function formatValue(field: VisitLogFieldName, value: unknown, unit?: string): string | null {
  if (isBlank(value)) return null;
  const choice = CHOICE_LABELS[field]?.[String(value)];
  if (choice) return choice;
  return unit ? `${value}${unit}` : String(value);
}

export interface ReviewRow {
  field: VisitLogFieldName | "recipient";
  label: string;
  /** 읽은 값. 비었으면 `null` */
  value: string | null;
  /** 필수인데 원문에 없음 */
  isMissing: boolean;
  /** 확인 필요일 때 근거 문장 */
  evidence: string | null;
}

export interface ExtractionView {
  rows: ReviewRow[];
  missingCount: number;
  ambiguousCount: number;
  /** 필수 항목이 비어 "확인 완료"를 누를 수 없을 때의 항목 이름들 */
  blockingLabels: string[];
  canConfirm: boolean;
  isRecipientCodeMismatch: boolean;
}

/** 서버 응답(`fields`·`review`)을 화면 줄로. `fields`가 없으면(추출 전·실패) `null`. */
export function buildExtractionView(detail: Pick<DocumentDetailResponse, "fields" | "review">): ExtractionView | null {
  const { fields, review } = detail;
  if (!fields) return null;
  const reviewMissing = new Set<VisitLogFieldName>(review?.missing ?? []);
  const blocking = new Set<VisitLogFieldName>([...requiredMissing(fields), ...[...reviewMissing].filter((f) => isBlank(fields[f]))]);
  const evidenceOf = new Map((review?.ambiguous ?? []).map((a) => [a.field, a.evidence] as const));
  const rows: ReviewRow[] = [
    { field: "recipient", label: "대상자", value: `${fields.recipientName} (${fields.recipientCode})`, isMissing: false, evidence: null },
  ];
  for (const def of FIELD_ORDER) {
    if (def.only && fields.serviceType !== def.only) continue;
    rows.push({
      field: def.field,
      label: def.label,
      value: formatValue(def.field, fields[def.field], def.unit),
      isMissing: blocking.has(def.field),
      evidence: evidenceOf.get(def.field) ?? null,
    });
  }
  // 확인 필요 표시가 화면에 보이지 않는 항목(방문·전화에 맞지 않는 항목)에 걸려 있으면 건수에서도 뺍니다.
  const shown = new Set(rows.map((r) => r.field));
  const missingCount = rows.filter((r) => r.isMissing).length;
  const ambiguousCount = [...evidenceOf.keys()].filter((f) => shown.has(f)).length;
  const blockingLabels = rows.filter((r) => r.isMissing).map((r) => r.label);
  return {
    rows,
    missingCount,
    ambiguousCount,
    blockingLabels,
    canConfirm: blocking.size === 0,
    isRecipientCodeMismatch: review?.isRecipientCodeMismatch ?? false,
  };
}

/** `CW-030` 안내 상자에 보일 오류 한 건: 제목(빨강), 해결 안내 한 줄, "직접 입력"을 함께 보일지. */
export interface UploadProblem {
  title: string;
  fix: string;
  /** 스캔본·추출 실패처럼 다시 올려도 안 되는 경우 "직접 입력"을 함께 보입니다(부록 B 336번). */
  manual: boolean;
  /** 네트워크 오류처럼 파일 탓이 아니면 같은 파일로 다시 올릴 수 있습니다. */
  retry?: boolean;
}

/**
 * 업로드 거절(400)을 명세 05장 `CW-030`의 오류 네 가지로 나눕니다. 서버의 `details.reason`(`PdfRejectReason`)을 봅니다.
 * 해결 안내 한 줄은 명세가 정하지 않아 시안의 문구입니다(부록 B 336번). "5MB·10쪽"은 화면 안내 문구와 같은 값입니다.
 */
export function uploadProblemOf(error: unknown): UploadProblem {
  if (!(error instanceof ApiError)) return { title: "업로드하지 못했습니다", fix: "네트워크를 확인하고 다시 시도해 주세요.", manual: false, retry: true };
  const reason = (error.details as { reason?: unknown } | null)?.reason;
  if (error.code === "DOCUMENT_NO_TEXT") return { title: "글자를 읽을 수 없는 PDF입니다", fix: "스캔본은 지원하지 않습니다. 직접 입력해 주세요.", manual: true };
  if (error.code === "DOCUMENT_TYPE_NOT_ALLOWED") {
    if (reason === "ENCRYPTED") return { title: "암호가 걸린 PDF입니다", fix: "암호를 푼 파일로 다시 올려 주세요.", manual: false };
    if (reason === "TOO_LARGE" || reason === "TOO_MANY_PAGES") return { title: "5MB·10쪽 이하의 PDF만 올릴 수 있습니다", fix: "날짜별로 나눠 올려 주세요.", manual: false };
    return { title: "올릴 수 없는 파일입니다", fix: "PDF 파일인지 확인하고 다른 파일을 골라 주세요.", manual: false };
  }
  return { title: "업로드하지 못했습니다", fix: error.message, manual: false };
}

/** 파일 크기 글자("1.2MB", 1MB보다 작으면 "320KB") */
export function fileSizeText(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
