import type { VisitLogFields } from "@ai-care/contracts";

// 확정(확인 완료) 때 다시 하는 필수 항목 검사 (명세 04 F-VLOG-01 표, F-VLOG-04). 사유 코드는 #114의 저장 검사와 같은 400 `VALIDATION_FAILED`의 `details.fields[].reason`에 싣습니다.
// 이슈 #114가 같은 검사를 쓸 수 있게 이 함수를 `@ai-care/shared/documents`에 둡니다(미수신 예외는 #114 2번에서 다듬음).

export interface FieldProblem {
  field: string;
  reason: "REQUIRED" | "MEMO_REQUIRED";
}

/** 검사에 쓰는 항목. 확정 전 기록은 날짜·방문 종류도 비어 있을 수 있습니다. */
export type ConfirmationDraft = Pick<
  VisitLogFields,
  "startTime" | "endTime" | "health" | "mealStatus" | "mealCount" | "medication" | "emotion" | "specialNote" | "memo" | "callResult" | "missedCallCount"
> & { visitDate: string | null; serviceType: VisitLogFields["serviceType"] | null };

const blank = (value: unknown): boolean => value === null || value === undefined || value === "";

export function findProblemsForConfirmation(draft: ConfirmationDraft): FieldProblem[] {
  const problems: FieldProblem[] = [];
  const need = (field: keyof ConfirmationDraft): void => {
    if (blank(draft[field])) {
      problems.push({ field, reason: "REQUIRED" });
    }
  };
  for (const field of ["visitDate", "startTime", "endTime", "serviceType", "specialNote"] as const) {
    need(field);
  }
  // 전화 미수신이면 건강·식사·복약·정서를 알 수 없어 필수를 풉니다(F-VLOG-01, 12/1 결정).
  const missedCall = draft.serviceType === "PHONE" && draft.callResult === "MISSED";
  if (!missedCall) {
    for (const field of ["health", "mealStatus", "medication", "emotion"] as const) {
      need(field);
    }
  }
  if (draft.mealStatus === "CONFIRMED") {
    need("mealCount");
  }
  if (draft.serviceType === "PHONE") {
    need("callResult");
    if (draft.callResult === "MISSED") {
      need("missedCallCount");
    }
  }
  if ((draft.health === "ABNORMAL" || draft.specialNote === "PRESENT") && blank(draft.memo)) {
    problems.push({ field: "memo", reason: "MEMO_REQUIRED" });
  }
  return problems;
}
