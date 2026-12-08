import { findVisitLogProblems, type VisitLogProblem, type VisitLogRuleInput } from "@ai-care/contracts";

// 확정(저장·확인 완료) 때 하는 필수 항목 검사 (명세 04 F-VLOG-01 표, F-VLOG-02·04). 사유 코드는 400 `VALIDATION_FAILED`의 `details.fields[].reason`에 싣습니다.
// #152가 확인 완료용으로 만들었고, #114가 조건 규칙을 contracts(`findVisitLogProblems`)로 옮겨 앱 폼·폼 저장·수정·확인 완료가 같은 규칙을 씁니다.
// 전화 미수신이면 건강·식사·복약·정서의 필수를 풀고, 제공 형태에 맞지 않는 칸에 값이 있으면 `NOT_FOR_SERVICE_TYPE`입니다.

export type FieldProblem = VisitLogProblem;

/** 검사에 쓰는 항목. 확정 전 기록은 날짜·방문 종류도 비어 있을 수 있습니다. */
export type ConfirmationDraft = VisitLogRuleInput;

export function findProblemsForConfirmation(draft: ConfirmationDraft): FieldProblem[] {
  return findVisitLogProblems(draft);
}
