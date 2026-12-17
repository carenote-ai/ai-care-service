import type { QueueMessage } from "@ai-care/contracts";
import { and, eq, isNotNull, lte, ne } from "drizzle-orm";
import { CLOSED_INCIDENT_STATUSES, incidents, notifications, recipientAssignments } from "../db/schema/index.js";
import type { OutboxDatabase } from "./outbox.js";

/**
 * 체인의 단계 발송(`step`이 있는 `PUSH_SEND`)은 보내기 전에 사건 상태를 봅니다(명세 F-NTF-01 11번).
 * 사건이 끝났으면(`RESOLVED`·`DISMISSED`) 보내지 않고 메시지를 지우고, 진행 중이면 늦게 처리됐어도 보냅니다.
 * 10분 넘게 늦은 메시지의 처리는 #107(F-ESC-08)입니다. 이 함수는 늦은 정도를 보지 않습니다.
 * 담당자 단계 알림은 그 단계에 다른 사람이 배정돼 있으면(배정 변경, #103 할 일 8) 이전 담당자 앞으로 예약된 것이므로 보내지 않습니다.
 * 그 단계에 배정이 없으면 보냅니다(알림을 놓치는 것보다 한 번 더 가는 편이 안전합니다).
 * 1·2차 동시 알림(119 보류 #105)은 1차 담당자에게도 `step` 2로 갑니다. 그 사건이 119 보류에 들어갔고(`call_hold_reason`이 있음)
 * 받는 사람이 지금 그 단계 이하(1차)에 배정돼 있으면 이전 담당자가 아니므로 보냅니다. 보류가 없는 사건은 예전처럼 막습니다(#103 할 일 8:
 * 1·2차가 서로 바뀐 뒤 예전 2차 앞으로 남은 2차 알림은 보내지 않음, #105 독립 검토 minor 5번). 상태를 볼 수 없음(#129)의 동시 알림은 받는 사람마다 자기 순서(`step`)로 만들어 이 조건에 막히지 않습니다.
 * `processQueueMessage`의 `shouldProcess`에 넘깁니다.
 */
export function createChainStepGuard(db: OutboxDatabase): (message: QueueMessage) => Promise<boolean> {
  return async (message) => {
    if (message.type !== "PUSH_SEND" || message.payload.step === null || message.incidentId === null) {
      return true;
    }
    const [incident] = await db
      .select({ status: incidents.status, callHoldReason: incidents.callHoldReason })
      .from(incidents)
      .where(eq(incidents.id, message.incidentId))
      .limit(1);
    // 사건 행을 못 찾으면 보냅니다. 알림을 놓치는 것보다 한 번 더 가는 편이 안전합니다.
    // 출동 확인 끝의 119 보류(`DISPATCH_NO_REPLY`, #135)는 `RESOLVED` 사건에 1·2차 동시 알림(`step` 2)을 보내므로 막지 않습니다(명세 F-INC-11 3번).
    if (incident && (CLOSED_INCIDENT_STATUSES as readonly string[]).includes(incident.status) && incident.callHoldReason !== "DISPATCH_NO_REPLY") {
      return false;
    }
    if (message.payload.target !== "ASSIGNEE") {
      return true;
    }
    const [replaced] = await db
      .select({ id: recipientAssignments.id })
      .from(notifications)
      .innerJoin(incidents, eq(incidents.id, notifications.incidentId))
      .innerJoin(
        recipientAssignments,
        and(eq(recipientAssignments.recipientId, incidents.recipientId), eq(recipientAssignments.alertPriority, notifications.step)),
      )
      .where(and(eq(notifications.id, message.payload.notificationId), ne(recipientAssignments.userId, notifications.userId)))
      .limit(1);
    if (replaced === undefined) {
      return true;
    }
    // 119 보류의 1·2차 동시 알림만: 보류에 들어간 사건이고 받는 사람이 지금 그 단계 이하에 배정돼 있음
    const [current] = await db
      .select({ id: recipientAssignments.id })
      .from(notifications)
      .innerJoin(incidents, and(eq(incidents.id, notifications.incidentId), isNotNull(incidents.callHoldReason)))
      .innerJoin(
        recipientAssignments,
        and(
          eq(recipientAssignments.recipientId, incidents.recipientId),
          eq(recipientAssignments.userId, notifications.userId),
          lte(recipientAssignments.alertPriority, notifications.step),
        ),
      )
      .where(eq(notifications.id, message.payload.notificationId))
      .limit(1);
    return current !== undefined;
  };
}
