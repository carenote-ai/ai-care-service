import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { asc, eq, inArray } from "drizzle-orm";

// 사건 타임라인이 읽는 쿼리 (명세 03 F-INC-06의 `P0` 부분, 06장 8-6, 이슈 #137). 읽기만 하고 어떤 행도 고치지 않습니다.
// 사건 생성·조치·종료는 `incident_events`에 없어 `incidents`·`incident_actions`·`notification_events`에서 읽습니다(06장 3-4, G-53).
// 이름·주소·전화번호·알림 문구 칸은 읽지 않습니다.

const { devices, incidentActions, incidentDevices, incidentEvents, incidents, notificationEvents, notifications, recipients, users } = schema;

export interface TimelineIncidentRow {
  id: string;
  recipientId: string;
  agencyId: string;
  type: (typeof incidents.$inferSelect)["type"];
  status: (typeof incidents.$inferSelect)["status"];
  detectedAt: Date;
  closedAt: Date | null;
  closeMethod: (typeof incidents.$inferSelect)["closeMethod"];
  outcome: (typeof incidents.$inferSelect)["outcome"];
  outcomeAt: Date | null;
}

export async function findTimelineIncident(db: DbExecutor, incidentId: string): Promise<TimelineIncidentRow | null> {
  const [row] = await db
    .select({
      id: incidents.id,
      recipientId: incidents.recipientId,
      agencyId: recipients.agencyId,
      type: incidents.type,
      status: incidents.status,
      detectedAt: incidents.detectedAt,
      closedAt: incidents.closedAt,
      closeMethod: incidents.closeMethod,
      outcome: incidents.outcome,
      outcomeAt: incidents.outcomeAt,
    })
    .from(incidents)
    .innerJoin(recipients, eq(recipients.id, incidents.recipientId))
    .where(eq(incidents.id, incidentId))
    .limit(1);
  return row ?? null;
}

/** 사건을 처음 감지한 카메라의 위치 라벨. 카메라 없이 생긴 사건(도움 요청 등)은 `null` */
export async function findFirstCameraLabel(db: DbExecutor, incidentId: string): Promise<string | null> {
  const [row] = await db
    .select({ label: devices.label })
    .from(incidentDevices)
    .innerJoin(devices, eq(devices.id, incidentDevices.deviceId))
    .where(eq(incidentDevices.incidentId, incidentId))
    .orderBy(asc(incidentDevices.detectedAt), asc(incidentDevices.createdAt))
    .limit(1);
  return row?.label ?? null;
}

export async function listIncidentEvents(db: DbExecutor, incidentId: string) {
  return db
    .select({ kind: incidentEvents.kind, detail: incidentEvents.detail, occurredAt: incidentEvents.occurredAt })
    .from(incidentEvents)
    .where(eq(incidentEvents.incidentId, incidentId))
    .orderBy(asc(incidentEvents.occurredAt), asc(incidentEvents.createdAt));
}

/** 이 사건 알림의 발송·도착·열람·실패 이력. 시각은 `notification_events.occurred_at` 그대로입니다. */
export async function listNotificationEvents(db: DbExecutor, incidentId: string) {
  return db
    .select({
      notificationId: notifications.id,
      type: notifications.type,
      step: notifications.step,
      receiverRole: users.role,
      status: notificationEvents.status,
      occurredAt: notificationEvents.occurredAt,
      recordedAt: notificationEvents.recordedAt,
    })
    .from(notificationEvents)
    .innerJoin(notifications, eq(notifications.id, notificationEvents.notificationId))
    .leftJoin(users, eq(users.id, notifications.userId))
    .where(inArray(notifications.incidentId, [incidentId]))
    .orderBy(asc(notificationEvents.occurredAt), asc(notificationEvents.recordedAt));
}

export async function listTimelineActions(db: DbExecutor, incidentId: string) {
  return db
    .select({ id: incidentActions.id, userId: incidentActions.userId, actionType: incidentActions.actionType, closeMethod: incidentActions.closeMethod, actedAt: incidentActions.actedAt })
    .from(incidentActions)
    .where(eq(incidentActions.incidentId, incidentId))
    .orderBy(asc(incidentActions.actedAt), asc(incidentActions.createdAt));
}
