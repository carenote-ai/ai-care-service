import type { ActionType, IncidentStatus, IncidentView } from "@ai-care/contracts";

// 사건을 호출한 담당자에게 어느 화면을 열고 주소를 보여 줄지 정하는 판단 (명세 03 F-INC-02, 06장 3-4, 이슈 #130).
// 사건 목록(`GET /incidents`)과 상세(`GET /incidents/{id}`)가 같은 이 함수를 씁니다. DB를 읽지 않고 시각도 넘겨 받으므로 시험하기 쉽습니다.
// 시각(`now`)은 호출하는 쪽이 DB 시각으로 넘깁니다. 기기 시각을 믿지 않습니다(공통 규약).
//
// 규칙 요약
// - 진행 중(`NOTIFYING_1ST`·`NOTIFYING_2ND`·`RECOVERY_PENDING`·`ESCALATED_119`): 배정된 담당자는 `RESPONSE`와 주소. 조치는 1·2차만.
// - 현장 대응(`ON_SITE`)·119 신고(`CALL_119`)로 끝난 사건: 조치 시각부터 `contact_view_after_close_min` 동안 1·2차에게 `RESPONSE`와 주소("대응 중").
//   조치한 본인이 연장하면 연장한 시각까지는 본인에게만 엽니다(다른 담당자는 처음 시각에서 닫힘).
// - 오탐으로 끝난 사건, 1·2차가 아닌 담당자, 끝난 뒤: `RECORD`와 주소 없음. 오탐으로 끝난 지 `incident.reopen_window_min` 안이면 다른 1·2차에게
//   119 신고만 받으므로 `canAct`가 참이고 `call119Until`에 마지막 시각을 줍니다(`view`는 그대로 `RECORD`, PR 본문 "확인이 필요한 점").
// - 같은 시간 안이면 1·2차(오탐을 누른 본인 포함)에게 "오탐 취소"(F-INC-09, #179)의 마지막 시각 `reopenUntil`을 줍니다.
//   이미 오탐 취소로 새 사건을 만든 사건(`isReopened`)은 새 사건이 체인을 이어 가므로 `reopenUntil`·`call119Until`이 모두 없습니다(#179 PR "확인이 필요한 점").

/** 진행 중인 사건의 상태(긴급 창이 카드를 두는 상태와 같습니다). 끝난 사건은 `RESOLVED`·`DISMISSED`입니다. */
export const OPEN_INCIDENT_STATUSES: readonly IncidentStatus[] = ["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING", "ESCALATED_119"];

export const isOpenStatus = (status: IncidentStatus): boolean => OPEN_INCIDENT_STATUSES.includes(status);

/**
 * 열람이 끝나기 이만큼(분) 전부터 "30분 연장"을 받고 `CONTACT_VIEW_ENDING`을 보냅니다(명세 03 F-INC-02, G-65).
 * `config/detection.yaml`에 이 값의 키가 없어 키를 지어내지 않고 상수로 둡니다(PR 본문에 적음).
 */
export const CONTACT_VIEW_ENDING_LEAD_MIN = 10;

const MIN_MS = 60_000;

export interface AccessConfig {
  /** `incident.contact_view_after_close_min` */
  contactViewAfterCloseMin: number;
  /** `incident.contact_view_extend_min` */
  contactViewExtendMin: number;
  /** `incident.contact_view_extend_max_count` */
  contactViewExtendMaxCount: number;
  /** `incident.reopen_window_min` */
  reopenWindowMin: number;
}

export interface ActionFact {
  userId: string;
  actionType: ActionType;
  actedAt: Date;
}

export interface AccessInput {
  now: Date;
  status: IncidentStatus;
  viewerId: string;
  /** 호출한 사람의 배정(`recipient_assignments.alert_priority`). 1차는 1, 2차는 2, 알림 순서가 없는 배정은 `null` */
  alertPriority: number | null;
  /** 사건을 끝낸 현장 대응·119 신고 조치 가운데 가장 이른 것(없으면 `null`). "대응 중"의 기준 시각과 "조치한 본인"입니다. */
  closeAction: ActionFact | null;
  /** 가장 나중 조치. 오탐으로 끝난 사건의 119 신고 가능 시각의 기준입니다. */
  latestAction: ActionFact | null;
  /** `incidents.contact_view_until`·`contact_view_extend_count`·`contact_view_extended_by` */
  contactViewUntil: Date | null;
  extendCount: number | null;
  extendedBy: string | null;
  /** 오탐 취소(F-INC-09)로 이 사건에서 새 사건을 만들었는지(`reopened_from_id`가 이 사건인 사건이 있음). 생략하면 거짓입니다. */
  isReopened?: boolean;
}

export interface IncidentAccess {
  view: IncidentView;
  canAct: boolean;
  /** 상세 주소와 전화번호를 응답에 넣을 수 있는지 */
  canSeeContact: boolean;
  /** 대응 중일 때 주소가 보이는 마지막 시각(진행 중이거나 대응 중이 아니면 `null`) */
  contactViewUntil: Date | null;
  canExtendContactView: boolean;
  call119Until: Date | null;
  /** "오탐 취소"(F-INC-09)를 누를 수 있는 마지막 시각. 그 대상자에게 진행 중인 사건이 있는지는 보지 않습니다(누르면 서버가 409). */
  reopenUntil: Date | null;
}

const RECORD_ONLY: IncidentAccess = {
  view: "RECORD",
  canAct: false,
  canSeeContact: false,
  contactViewUntil: null,
  canExtendContactView: false,
  call119Until: null,
  reopenUntil: null,
};

export function computeAccess(input: AccessInput, config: AccessConfig): IncidentAccess {
  const isAlertAssignee = input.alertPriority === 1 || input.alertPriority === 2;
  const nowMs = input.now.getTime();

  if (isOpenStatus(input.status)) {
    return { ...RECORD_ONLY, view: "RESPONSE", canAct: isAlertAssignee, canSeeContact: true };
  }

  const { closeAction, latestAction } = input;
  if (input.status === "RESOLVED" && closeAction !== null) {
    const baseEndMs = closeAction.actedAt.getTime() + config.contactViewAfterCloseMin * MIN_MS;
    // 연장한 시각은 연장한 본인에게만 적용합니다. 다른 담당자는 처음 시각에서 닫힙니다.
    const extendedEndMs = input.extendedBy === input.viewerId && input.contactViewUntil !== null ? input.contactViewUntil.getTime() : 0;
    const endMs = Math.max(baseEndMs, extendedEndMs);
    if (isAlertAssignee && nowMs < endMs) {
      const isActor = closeAction.userId === input.viewerId;
      const hasExtensionLeft = (input.extendCount ?? 0) < config.contactViewExtendMaxCount;
      const isNearEnd = endMs - nowMs <= CONTACT_VIEW_ENDING_LEAD_MIN * MIN_MS;
      return {
        view: "RESPONSE",
        canAct: true,
        canSeeContact: true,
        contactViewUntil: new Date(endMs),
        canExtendContactView: isActor && hasExtensionLeft && isNearEnd,
        call119Until: null,
        reopenUntil: null,
      };
    }
    return RECORD_ONLY;
  }

  if (input.status === "DISMISSED" && latestAction?.actionType === "FALSE_ALARM" && input.isReopened !== true) {
    const untilMs = latestAction.actedAt.getTime() + config.reopenWindowMin * MIN_MS;
    if (isAlertAssignee && nowMs < untilMs) {
      const until = new Date(untilMs);
      // 119 신고는 오탐을 누른 본인을 뺀 1·2차, 오탐 취소는 본인을 포함한 1·2차입니다(F-INC-09 1번 "조치한 사람이나 1·2차 배정자").
      return latestAction.userId !== input.viewerId ? { ...RECORD_ONLY, canAct: true, call119Until: until, reopenUntil: until } : { ...RECORD_ONLY, reopenUntil: until };
    }
  }
  return RECORD_ONLY;
}

/** 연장을 받은 뒤의 마지막 시각. 지금 끝나는 시각에서 `contact_view_extend_min`분을 더합니다. */
export function extendedUntil(currentEnd: Date, config: Pick<AccessConfig, "contactViewExtendMin">): Date {
  return new Date(currentEnd.getTime() + config.contactViewExtendMin * MIN_MS);
}
