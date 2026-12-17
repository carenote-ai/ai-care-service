import type { Step } from "@ai-care/contracts";
import { asc, eq } from "drizzle-orm";
import { devices, incidentDevices, recipients } from "../db/schema/index.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { INCIDENT_NOTIFICATION_TYPES, renderIncidentNotification } from "../incident/notification-templates.js";
import type { DbExecutor, OutboxContext } from "../queue/outbox.js";
import { requestGuardianFallAlerts } from "./first-step.js";
import type { IncidentRow } from "./phase-registry.js";

// 누움 확인(`CONFIRM_ONLY`) 사건의 알림 (명세 03 F-INC-08, 이슈 #176).
// - 1차(사건을 만들 때, #174)와 2차(1차 무응답으로 넘길 때), 배정이 바뀐 새 담당자에게 같은 문구 `LYING_CHECK`를 보냅니다.
// - 낙상 체인으로 넘어갈 때(2차 무응답으로 재확인을 시작하거나, 담당자가 "낙상 체인으로 전환"을 누를 때) 보호자 알림을 그때 보냅니다(부록 B 205번).
//   본인에게는 보내지 않습니다(확인 10).

export type LyingCheckIncident = Pick<IncidentRow, "id" | "traceId" | "recipientId" | "features" | "detectedAt" | "deviceSentAt" | "sourceDeviceId">;

/**
 * `{n}분째`의 n. 감지 폰이 보낸 두 시각의 차(보낸 시각 - 누움 시작)에 사건이 생긴 뒤 흐른 시간(서버 시각끼리)을 더합니다.
 * 기기 시각과 서버 시각을 섞어 빼지 않으려는 것입니다(#174와 같은 방식). 누움 시작이 없으면 사건이 생긴 뒤 흐른 시간만 셉니다. 최소 1분.
 */
export function lyingMinutesAt(incident: Pick<LyingCheckIncident, "features" | "detectedAt" | "deviceSentAt">, now: Date): number {
  const features = (incident.features ?? {}) as Record<string, unknown>;
  const since = typeof features.lyingSince === "string" ? new Date(features.lyingSince).getTime() : Number.NaN;
  const sent = incident.deviceSentAt?.getTime() ?? Number.NaN;
  const atDetection = Number.isNaN(since) || Number.isNaN(sent) ? 0 : Math.max(0, sent - since);
  const elapsed = Math.max(0, now.getTime() - incident.detectedAt.getTime());
  return Math.max(1, Math.round((atDetection + elapsed) / 60_000));
}

async function cameraLabelOf(db: DbExecutor, incident: Pick<LyingCheckIncident, "id" | "sourceDeviceId">): Promise<string> {
  if (incident.sourceDeviceId) {
    const [device] = await db.select({ label: devices.label }).from(devices).where(eq(devices.id, incident.sourceDeviceId)).limit(1);
    if (device) {
      return device.label;
    }
  }
  const [camera] = await db
    .select({ label: devices.label })
    .from(incidentDevices)
    .innerJoin(devices, eq(devices.id, incidentDevices.deviceId))
    .where(eq(incidentDevices.incidentId, incident.id))
    .orderBy(asc(incidentDevices.createdAt))
    .limit(1);
  return camera?.label ?? "";
}

/** 누움 확인 요청(`LYING_CHECK`)을 한 담당자에게 만듭니다. 문구는 #102 템플릿입니다. 부르는 쪽 트랜잭션의 아웃박스에 들어갑니다. */
export async function requestLyingCheck(
  ctx: OutboxContext,
  input: { incident: LyingCheckIncident; userId: string; step: Step; now: Date },
): Promise<{ notificationId: string }> {
  const { incident } = input;
  const [recipient] = await ctx.tx.select({ name: recipients.name }).from(recipients).where(eq(recipients.id, incident.recipientId)).limit(1);
  return requestIncidentNotification(ctx, {
    incidentId: incident.id,
    userId: input.userId,
    type: INCIDENT_NOTIFICATION_TYPES.LYING_CHECK,
    step: input.step,
    target: "ASSIGNEE",
    ...renderIncidentNotification("LYING_CHECK", {
      recipientName: recipient?.name ?? "",
      placeLabel: await cameraLabelOf(ctx.tx, incident),
      lyingMinutes: lyingMinutesAt(incident, input.now),
    }),
    traceId: incident.traceId,
  });
}

/**
 * 누움 확인 사건이 낙상 체인(`CHAIN`)으로 바뀐 같은 트랜잭션에서 부릅니다: 보호자 알림이 켜져 있으면 연결 중인 보호자에게 낙상과 같은 공유 알림을 보냅니다.
 * 방식을 바꾸는 조건부 업데이트가 성공한 뒤에만 부릅니다(바뀐 행이 0이면 보내지 않음).
 */
export async function notifyGuardiansOfLyingChain(
  ctx: OutboxContext,
  incident: Pick<LyingCheckIncident, "id" | "traceId" | "recipientId" | "sourceDeviceId">,
  now: Date,
): Promise<void> {
  const [recipient] = await ctx.tx
    .select({ name: recipients.name, isGuardianAlertEnabled: recipients.isGuardianAlertEnabled })
    .from(recipients)
    .where(eq(recipients.id, incident.recipientId))
    .limit(1);
  if (!recipient?.isGuardianAlertEnabled) {
    return;
  }
  await requestGuardianFallAlerts(ctx, {
    incidentId: incident.id,
    traceId: incident.traceId,
    recipientId: incident.recipientId,
    text: { recipientName: recipient.name, cameraLabel: await cameraLabelOf(ctx.tx, incident), at: now },
  });
}
