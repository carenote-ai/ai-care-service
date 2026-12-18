import type { Step } from "@ai-care/contracts";
import { and, asc, eq, inArray } from "drizzle-orm";
import { CHAIN_ACTIVE_STATUSES, devices, incidentDevices, incidents, recipients } from "../db/schema/index.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { INCIDENT_NOTIFICATION_TYPES, renderIncidentNotification, type IncidentNotificationTemplate } from "../incident/notification-templates.js";
import type { Logger } from "../logger.js";
import { requestLyingCheck } from "./lying-check.js";
import { dbNow } from "./timers.js";
import type { OutboxContext } from "../queue/outbox.js";

// 진행 중인 사건의 1·2차 배정이 바뀔 때 (명세 02 F-RCP-03, 05장 12, 이슈 #103 할 일 8, #90 할 일 8).
// - 새 담당자에게 진행 중인 사건을 바로 긴급 알림(`INCIDENT_STEP`)으로 보냅니다. 타이머는 다시 잡지 않습니다.
// - 예약된 다음 알림(2차 전이의 단계 알림)은 따로 만들어 두지 않고 넘어갈 때 그 시점의 배정에서 받는 사람을 읽으므로, 새 배정 앞으로 갑니다.
// - 이전 담당자 앞으로 큐에 남은 단계 알림은 보내기 전 확인(`createChainStepGuard`)이 버립니다. 이미 보낸 알림은 다시 보내지 않습니다.

export interface AssignmentChange {
  /** 배정이 바뀐 단계와 새 담당자. 바뀌지 않은 단계는 넣지 않습니다. */
  newAssignees: Partial<Record<Step, string>>;
}

/**
 * 배정을 바꾼 트랜잭션에서 부릅니다(배정 표를 바꾼 뒤). 대상자의 체인 진행 중 사건을 잠그고, 이미 알림이 갔어야 할 단계(지금 단계 이하)의
 * 새 담당자에게 단계 알림을 만듭니다. 아직 오지 않은 단계(1단계 사건의 새 2차)는 2차 전이 때 새 배정으로 알림이 가므로 지금 보내지 않습니다.
 * 잠금 순서는 대상자 행 → 사건 행입니다(타이머·조치는 사건 행만 잠그므로 교착이 없습니다).
 * 누움 확인 방식(`CONFIRM_ONLY`) 사건의 새 담당자에게는 단계 알림 대신 누움 확인 요청(`LYING_CHECK`)을 보냅니다(#176).
 */
export async function notifyReassignedAssignees(
  ctx: OutboxContext,
  input: { recipientId: string; change: AssignmentChange; logger?: Logger },
): Promise<{ notificationIds: string[] }> {
  const { tx } = ctx;
  const steps = (Object.keys(input.change.newAssignees).map(Number) as Step[]).sort();
  if (steps.length === 0) {
    return { notificationIds: [] };
  }
  const active = await tx
    .select()
    .from(incidents)
    .where(and(eq(incidents.recipientId, input.recipientId), inArray(incidents.status, [...CHAIN_ACTIVE_STATUSES])))
    .for("update");
  const notificationIds: string[] = [];
  if (active.length === 0) {
    return { notificationIds };
  }
  const [recipient] = await tx.select({ name: recipients.name }).from(recipients).where(eq(recipients.id, input.recipientId)).limit(1);
  for (const incident of active) {
    if (incident.currentStep === null || (incident.escalationMode !== "CHAIN" && incident.escalationMode !== "CONFIRM_ONLY")) {
      // 늦게 도착한 기록(재확인 전, 단계 없음)은 단계 알림이 아직 나가지 않았습니다.
      continue;
    }
    const [camera] = await tx
      .select({ label: devices.label })
      .from(incidentDevices)
      .innerJoin(devices, eq(devices.id, incidentDevices.deviceId))
      .where(eq(incidentDevices.incidentId, incident.id))
      .orderBy(asc(incidentDevices.createdAt))
      .limit(1);
    for (const step of steps) {
      const userId = input.change.newAssignees[step];
      if (!userId || step > incident.currentStep) {
        continue;
      }
      if (incident.escalationMode === "CONFIRM_ONLY") {
        const { notificationId } = await requestLyingCheck(ctx, { incident, userId, step, now: await dbNow(tx) });
        notificationIds.push(notificationId);
        input.logger?.info("배정 변경으로 새 담당자에게 누움 확인을 알림", { traceId: incident.traceId, incidentId: incident.id, step });
        continue;
      }
      const template: IncidentNotificationTemplate = step === 2 ? "STEP_SECOND" : incident.type === "HELP_REQUEST" ? "STEP_HELP_REQUEST" : "STEP_FALL";
      const { notificationId } = await requestIncidentNotification(ctx, {
        incidentId: incident.id,
        userId,
        type: INCIDENT_NOTIFICATION_TYPES[template],
        step,
        target: "ASSIGNEE",
        ...renderIncidentNotification(template, { recipientName: recipient?.name ?? "", cameraLabel: camera?.label ?? "", at: incident.detectedAt }),
        traceId: incident.traceId,
      });
      notificationIds.push(notificationId);
      input.logger?.info("배정 변경으로 새 담당자에게 사건을 알림", { traceId: incident.traceId, incidentId: incident.id, step });
    }
  }
  return { notificationIds };
}
