import type { ActionType, ChosenCloseMethod, CloseMethod, EscalationMode, IncidentStatus } from "@ai-care/contracts";
import { type ActionFact, type IncidentAccess, isOpenStatus } from "./incident-access.js";

// 조치를 받을 수 있는지와 그 결과를 정하는 판단 (명세 03 F-INC-03 표·5번과 아래 두 줄, 이슈 #108 할 일 1·4·5·6).
// DB를 읽지 않고 시각도 받지 않습니다(열람 판단 `computeAccess`의 결과를 넘겨 받음). 그래서 상태·조치 조합을 표처럼 시험할 수 있습니다.
//
// 조치의 우선순위: 119 신고 > 현장 출동 > 오탐. 낮은 쪽으로는 바뀌지 않습니다.
//   - 대응 중(현장 대응·119 신고로 끝난 뒤 `contact_view_after_close_min`과 연장)에 119 신고 → 조치가 119 신고로 바뀝니다(상태는 `RESOLVED` 그대로).
//   - 오탐으로 끝난 지 `reopen_window_min` 안에 다른 담당자가 119 신고 → `RESOLVED`와 119 신고. 오탐을 누른 본인은 열람 판단과 같이 뺍니다.
//   - 그 밖의 끝난 사건은 모두 409입니다.

/** 담당자가 이 API로 저장할 수 있는 조치 */
export type RecordableAction = Extract<ActionType, "ON_SITE" | "FALSE_ALARM" | "CALL_119" | "ESCALATE_CHAIN">;

export interface ActionPolicyInput {
  status: IncidentStatus;
  /** 사건의 알림 방식. `ESCALATE_CHAIN`은 누움 확인(`CONFIRM_ONLY`) 사건에서만 받습니다. */
  escalationMode: EscalationMode;
  actionType: RecordableAction;
  /** 요청의 종료 수단. 119 신고는 없음 */
  closeMethod: ChosenCloseMethod | undefined;
  /** 호출한 사람 기준 열람 판단(`computeAccess`): 끝난 사건에서 "대응 중"인지, 오탐 뒤 119 신고를 받을 수 있는지를 여기서 읽습니다. */
  access: IncidentAccess;
  /** 가장 나중 조치. 없으면 `null` */
  latestAction: ActionFact | null;
}

export type ActionDecision =
  | {
      kind: "ACCEPT";
      /** 조치를 저장한 뒤의 사건 상태 */
      nextStatus: "RESOLVED" | "DISMISSED";
      /** 조치 행과 사건에 기록할 종료 수단. 119 신고는 `CALL_119` */
      closeMethod: CloseMethod;
      /** 사건의 끝난 시각·끝낸 사람·종료 수단(`closed_at`·`closed_by`·`close_method`)을 이 조치로 채웁니다. 대응 중의 119 신고(처음 끝낸 기록은 두고 조치와 종료 수단만 바뀜)는 거짓입니다. */
      recordsClose: boolean;
      /** 이미 끝난 사건의 조치를 119 신고로 바꿈(대응 중의 119 신고, 오탐 뒤 119 신고) */
      isOverride: boolean;
      /** 조치가 오탐이라 결과 분류를 오탐으로 미리 채움(F-INC-04 5번) */
      fillsFalseAlarmOutcome: boolean;
      /** 오탐으로 자동 기록했던 결과 분류를 비움: 오탐 뒤 119 신고로 사건이 실제 신고가 됐기 때문 */
      clearsFalseAlarmOutcome: boolean;
      /** 모의 119 접수 함수를 부름(사유 `MANUAL`) */
      reportsEmergency: boolean;
    }
  /** 누움 확인 사건을 낙상 체인으로 바꿉니다(F-INC-08). 사건을 끝내지 않고 종료 수단이 없습니다. 조치 제한시간을 새로 시작합니다. */
  | { kind: "ESCALATE_CHAIN" }
  /** 409 `INCIDENT_ALREADY_CLOSED`(현재 상태 포함) */
  | { kind: "ALREADY_CLOSED" }
  /** 403 `INCIDENT_ACTION_NOT_ALLOWED`: 지금 상태에서 받지 않는 조치(`ESCALATED_119`의 119 신고) */
  | { kind: "NOT_ALLOWED" }
  /** 400 `VALIDATION_FAILED`: 이 상태에서 받지 않는 종료 수단 조합 */
  | { kind: "INVALID_CLOSE_METHOD"; reason: string };

const NOT_ALLOWED: ActionDecision = { kind: "NOT_ALLOWED" };
const ALREADY_CLOSED: ActionDecision = { kind: "ALREADY_CLOSED" };

function accept(input: ActionPolicyInput, nextStatus: "RESOLVED" | "DISMISSED", extra: Partial<Pick<Extract<ActionDecision, { kind: "ACCEPT" }>, "recordsClose" | "isOverride" | "clearsFalseAlarmOutcome">> = {}): ActionDecision {
  return {
    kind: "ACCEPT",
    nextStatus,
    closeMethod: input.actionType === "CALL_119" ? "CALL_119" : (input.closeMethod as CloseMethod),
    recordsClose: extra.recordsClose ?? false,
    isOverride: extra.isOverride ?? false,
    fillsFalseAlarmOutcome: input.actionType === "FALSE_ALARM",
    clearsFalseAlarmOutcome: extra.clearsFalseAlarmOutcome ?? false,
    reportsEmergency: input.actionType === "CALL_119",
  };
}

/**
 * 회복 확인 대기의 "확인하고 끝내기"(G-62, 풀스택 결정 2026-12-05): 종료 수단이 `VISIT`이면 `ON_SITE`, `PHONE`·`SCREEN_ONLY`이면 `FALSE_ALARM`으로만 받습니다.
 * 앱이 이 규칙으로 보내므로 어긋난 조합은 잘못된 요청(400)입니다.
 */
function recoveryPendingMismatch(actionType: RecordableAction, closeMethod: ChosenCloseMethod | undefined): string | null {
  if (actionType === "ON_SITE") {
    return closeMethod === "VISIT" ? null : "close_method_must_be_visit_for_on_site_when_recovery_pending";
  }
  if (actionType === "FALSE_ALARM") {
    return closeMethod === "PHONE" || closeMethod === "SCREEN_ONLY" ? null : "close_method_must_be_phone_or_screen_only_for_false_alarm_when_recovery_pending";
  }
  return null;
}

export function decideAction(input: ActionPolicyInput): ActionDecision {
  const { status, actionType } = input;

  if (actionType === "ESCALATE_CHAIN") {
    // 끝난 사건은 409, 진행 중이어도 누움 확인 사건의 1·2차 단계가 아니면(낙상 체인, 회복 확인 대기, 119) 403입니다.
    if (!isOpenStatus(status)) {
      return ALREADY_CLOSED;
    }
    return input.escalationMode === "CONFIRM_ONLY" && (status === "NOTIFYING_1ST" || status === "NOTIFYING_2ND") ? { kind: "ESCALATE_CHAIN" } : NOT_ALLOWED;
  }

  if (isOpenStatus(status)) {
    if (status === "ESCALATED_119") {
      // 119는 이미 접수 단계입니다. 현장 대응과 오탐만 받고 둘 다 `RESOLVED`입니다(명세 F-INC-03 "ESCALATED_119 상태에서는").
      if (actionType === "CALL_119") {
        return NOT_ALLOWED;
      }
      return accept(input, "RESOLVED", { recordsClose: true });
    }
    if (status === "RECOVERY_PENDING") {
      const mismatch = recoveryPendingMismatch(actionType, input.closeMethod);
      if (mismatch) {
        return { kind: "INVALID_CLOSE_METHOD", reason: mismatch };
      }
    }
    // `NOTIFYING_1ST`·`NOTIFYING_2ND`·`RECOVERY_PENDING`: 조치마다 결과 상태가 하나입니다.
    return accept(input, actionType === "FALSE_ALARM" ? "DISMISSED" : "RESOLVED", { recordsClose: true });
  }

  // 끝난 사건: 119 신고만 우선순위 예외로 받습니다.
  if (actionType !== "CALL_119") {
    return ALREADY_CLOSED;
  }
  if (status === "RESOLVED") {
    // 대응 중(열람 판단이 `RESPONSE`)이고 조치가 아직 119 신고가 아닐 때만 119 신고로 바꿉니다. 이미 119 신고이면 같은 순위라 바뀌지 않습니다.
    if (input.access.view === "RESPONSE" && input.access.canAct && input.latestAction?.actionType !== "CALL_119") {
      return accept(input, "RESOLVED", { isOverride: true });
    }
    return ALREADY_CLOSED;
  }
  // `DISMISSED`: 오탐으로 끝난 지 `reopen_window_min` 안이고 오탐을 누른 본인이 아닌 1·2차(`call119Until`이 있을 때)
  if (status === "DISMISSED" && input.access.call119Until !== null && input.access.canAct) {
    return accept(input, "RESOLVED", { recordsClose: true, isOverride: true, clearsFalseAlarmOutcome: true });
  }
  return ALREADY_CLOSED;
}
