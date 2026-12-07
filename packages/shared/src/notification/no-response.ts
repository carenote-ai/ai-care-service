import { and, eq, isNull } from "drizzle-orm";
import { guardians, incidents, notifications, recipients } from "../db/schema/index.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { INCIDENT_NOTIFICATION_TYPES, renderIncidentNotification } from "../incident/notification-templates.js";
import type { OutboxContext } from "../queue/outbox.js";

// 보호자에게 "담당자 무응답"(`INCIDENT_NO_RESPONSE`)을 보내는 함수 (명세 F-ESC-01, 05장 12, 이슈 #102 할 일 6).
// 1·2차가 모두 응답하지 않아 119로 넘어갈 때 #104의 공통 함수 4단계가 부릅니다. 모의 119 접수 결과를 받은 뒤에 이 알림 1건만 보내고
// "119 신고됨"을 보호자에게 따로 보내지 않습니다. 접수에 실패하면 `EMERGENCY_CALL_FAILED`입니다(G-61, 풀스택 결정 2026-12-05).
//
// 호출한 쪽 트랜잭션 안에서 알림 행(`QUEUED`)과 아웃박스 `PUSH_SEND`(긴급 큐, `target` `GUARDIAN`, `step` 없음)를 함께 만듭니다.
// 커밋한 뒤 `outbox.publishNow(ctx.pendingIds)`를 부르거나 `outbox.transaction` 안에서 부르면 자동으로 나갑니다.
// 보호자 알림은 서브 흐름입니다. 이 알림이 실패해도 체인·119 전환에는 영향이 없습니다.

export async function requestNoResponseNotifications(ctx: OutboxContext, input: { incidentId: string }): Promise<{ notificationIds: string[] }> {
  const { tx } = ctx;
  // 사건 행을 잠급니다. 같은 사건으로 두 곳(API 타이머, DLQ 처리기 등)이 동시에 불러도 뒤 호출은 앞 호출이 끝날 때까지 기다렸다가
  // 이미 만든 알림을 보고 건너뜁니다. 잠그지 않으면 둘 다 "아직 없음"으로 보고 보호자에게 2건이 갑니다.
  const [incident] = await tx
    .select({ recipientId: incidents.recipientId, traceId: incidents.traceId })
    .from(incidents)
    .where(eq(incidents.id, input.incidentId))
    .limit(1)
    .for("update");
  if (!incident) {
    throw new Error("사건을 찾을 수 없습니다");
  }
  const [recipient] = await tx
    .select({ name: recipients.name, isGuardianAlertEnabled: recipients.isGuardianAlertEnabled })
    .from(recipients)
    .where(eq(recipients.id, incident.recipientId))
    .limit(1);
  // 공유 알림이 꺼진 대상자의 사건에는 보호자 알림을 만들지 않습니다.
  if (!recipient || !recipient.isGuardianAlertEnabled) {
    return { notificationIds: [] };
  }

  const linked = await tx
    .select({ userId: guardians.userId })
    .from(guardians)
    .where(and(eq(guardians.recipientId, incident.recipientId), isNull(guardians.unlinkedAt)));
  const text = renderIncidentNotification("GUARDIAN_NO_RESPONSE", { recipientName: recipient.name });

  const notificationIds: string[] = [];
  for (const userId of new Set(linked.map((g) => g.userId))) {
    // 같은 사건에서 두 번 불려도(재시도·동시 호출) 보호자에게는 한 번만 갑니다.
    const [already] = await tx
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.incidentId, input.incidentId), eq(notifications.userId, userId), eq(notifications.type, INCIDENT_NOTIFICATION_TYPES.GUARDIAN_NO_RESPONSE)))
      .limit(1);
    if (already) {
      continue;
    }
    const { notificationId } = await requestIncidentNotification(ctx, {
      incidentId: input.incidentId,
      userId,
      type: INCIDENT_NOTIFICATION_TYPES.GUARDIAN_NO_RESPONSE,
      step: null,
      target: "GUARDIAN",
      ...text,
      traceId: incident.traceId,
    });
    notificationIds.push(notificationId);
  }
  return { notificationIds };
}
