// 안부확인 입력 항목의 조건 규칙 (명세 04 F-VLOG-01 표와 목록, 이슈 #114 할 일 2).
// 서버 검증(`POST`·`PATCH /visit-logs`, PDF 확인 완료)과 앱 폼(`CW-020`·`CW-031`)이 같은 함수를 써서 "화면의 검증과 서버의 검증 결과가 같다"를 지킵니다(F-VLOG-02).
// 형식(선택지 값, 숫자, 300자)은 zod 정의(`VisitLogInput`)가 보고, 이 파일은 칸 사이의 조건만 봅니다.
import { z } from "zod";
import type { VisitLogFields } from "./fields.js";

/** 방문일 때만 쓰는 항목. 전화 기록에 값이 있으면 `NOT_FOR_SERVICE_TYPE`입니다. */
export const VISIT_ONLY_FIELDS = ["temperatureC", "systolicBp", "diastolicBp", "fallRiskEnv", "fireHeating", "cameraStatus"] as const;

/** 전화일 때만 쓰는 항목. 방문 기록에 값이 있으면 `NOT_FOR_SERVICE_TYPE`입니다. */
export const PHONE_ONLY_FIELDS = ["callResult", "missedCallCount", "voiceAbnormality"] as const;

/** 언제나 필수인 항목. */
export const VISIT_LOG_ALWAYS_REQUIRED = ["visitDate", "startTime", "endTime", "serviceType", "specialNote"] as const;

/** 전화 미수신이 아니면 필수인 항목. 미수신이면 알 수 없어 필수를 풉니다(12/1 결정, 평가세트 확정 필요 1). */
export const VISIT_LOG_REQUIRED_UNLESS_MISSED_CALL = ["health", "mealStatus", "medication", "emotion"] as const;

/**
 * 지난 날짜는 이만큼 전까지 입력할 수 있습니다(F-VLOG-02 `[제안]`). 앞날은 받지 않습니다.
 * 명세 1장 5와 `config/detection.yaml`에 키가 없어 폼(날짜 고르기)과 서버가 함께 읽도록 정의 옆에 둡니다(이슈 #114 PR 본문).
 */
export const VISIT_LOG_BACKDATE_DAYS = 7;

/**
 * 필드별 사유 코드. 400 `VALIDATION_FAILED`의 `details.fields[].reason`에 싣습니다.
 * - `REQUIRED`: 필수인데 비어 있음 (조건부 필수 포함)
 * - `MEMO_REQUIRED`: 건강 "이상"이나 특이사항 "있음"인데 메모가 비어 있음
 * - `NOT_FOR_SERVICE_TYPE`: 제공 형태에 맞지 않는 항목에 값이 있음(방문 기록의 수신 여부 등)
 * - `DATE_OUT_OF_RANGE`: 방문일이 앞날이거나 `VISIT_LOG_BACKDATE_DAYS`보다 전임
 * - `NOT_EDITABLE`: 확정된 기록에서 바꿀 수 없는 항목을 바꾸려 함(방문일)
 */
export const VisitLogProblemReason = z.enum(["REQUIRED", "MEMO_REQUIRED", "NOT_FOR_SERVICE_TYPE", "DATE_OUT_OF_RANGE", "NOT_EDITABLE"]);
export type VisitLogProblemReason = z.infer<typeof VisitLogProblemReason>;

export interface VisitLogProblem {
  field: string;
  reason: VisitLogProblemReason;
}

/** 조건 검사에 쓰는 항목. 확인 전(`DRAFT`) 기록은 날짜·제공 형태도 비어 있을 수 있어 넓게 받습니다. */
export type VisitLogRuleInput = Partial<Omit<VisitLogFields, "recipientCode" | "recipientName" | "careWorkerName" | "visitDate" | "serviceType">> & {
  visitDate?: string | null;
  serviceType?: VisitLogFields["serviceType"] | null;
};

const blank = (value: unknown): boolean => value === null || value === undefined || value === "";

/** 조건 규칙을 어긴 항목 목록. 비었으면 통과입니다. 순서는 위 상수의 순서를 따릅니다. */
export function findVisitLogProblems(input: VisitLogRuleInput): VisitLogProblem[] {
  const problems: VisitLogProblem[] = [];
  const need = (field: keyof VisitLogRuleInput): void => {
    if (blank(input[field])) problems.push({ field, reason: "REQUIRED" });
  };
  for (const field of VISIT_LOG_ALWAYS_REQUIRED) need(field);

  const isPhone = input.serviceType === "PHONE";
  const isMissedCall = isPhone && input.callResult === "MISSED";
  if (!isMissedCall) {
    for (const field of VISIT_LOG_REQUIRED_UNLESS_MISSED_CALL) need(field);
  }
  if (input.mealStatus === "CONFIRMED") need("mealCount");
  if (isPhone) {
    need("callResult");
    if (input.callResult === "MISSED") need("missedCallCount");
  }
  if ((input.health === "ABNORMAL" || input.specialNote === "PRESENT") && blank(input.memo)) {
    problems.push({ field: "memo", reason: "MEMO_REQUIRED" });
  }
  // 제공 형태에 맞지 않는 항목: 폼은 숨기므로 값이 오면 잘못 남은 값입니다.
  const outOfScope = input.serviceType === "VISIT" ? PHONE_ONLY_FIELDS : isPhone ? VISIT_ONLY_FIELDS : [];
  for (const field of outOfScope) {
    if (!blank(input[field])) problems.push({ field, reason: "NOT_FOR_SERVICE_TYPE" });
  }
  return problems;
}

/**
 * 저장 전에 채우는 기본값. 식사를 거르면 끼니 수가 비었을 때 0입니다(12/1 결정, 평가세트 확정 필요 2).
 * 입력을 바꾸지 않고 새 객체를 돌려줍니다.
 */
export function applyVisitLogDefaults<T extends VisitLogRuleInput>(input: T): T {
  if (input.mealStatus === "SKIPPED" && blank(input.mealCount)) {
    return { ...input, mealCount: 0 };
  }
  return input;
}

/** `YYYY-MM-DD` 두 날짜 사이의 일 수(`to - from`). */
function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * 방문일이 입력 가능한 범위인지. `today`는 한국 날짜(`YYYY-MM-DD`)이고 서버는 DB 시각으로 구합니다(기기 시각을 믿지 않음).
 * 오늘부터 `VISIT_LOG_BACKDATE_DAYS`일 전까지 참입니다.
 */
export function isVisitDateInRange(visitDate: string, today: string): boolean {
  const ago = daysBetween(visitDate, today);
  return ago >= 0 && ago <= VISIT_LOG_BACKDATE_DAYS;
}
