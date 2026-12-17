import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, asc, eq, inArray } from "drizzle-orm";
import { OPEN_INCIDENT_STATUSES } from "./incident-access.js";

// 오탐으로 끝낸 사건 다시 열기(F-INC-09, 이슈 #179)가 읽고 쓰는 쿼리. 상태를 바꾸는 쿼리는 현재 상태를 조건으로 거는 조건부 업데이트입니다.

const { devices, incidentClips, incidentDevices, incidents } = schema;

export type IncidentInsert = typeof incidents.$inferInsert;

/** 그 대상자의 진행 중인 사건(`NOTIFYING_1ST`·`NOTIFYING_2ND`·`RECOVERY_PENDING`·`ESCALATED_119`)이 있으면 그 하나의 ID */
export async function findOpenIncidentId(db: DbExecutor, recipientId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: incidents.id })
    .from(incidents)
    .where(and(eq(incidents.recipientId, recipientId), inArray(incidents.status, [...OPEN_INCIDENT_STATUSES])))
    .limit(1);
  return row?.id ?? null;
}

/** 사건을 만든 기기의 표시 이름(1차 알림 문구의 카메라 이름). 기기가 없으면 `null` */
export async function findDeviceLabel(db: DbExecutor, deviceId: string): Promise<string | null> {
  const [row] = await db.select({ label: devices.label }).from(devices).where(eq(devices.id, deviceId)).limit(1);
  return row?.label ?? null;
}

/** 원래 사건을 만든 감지 이벤트의 카메라 줄(`incident_devices`에서 `event_id` = `source_event_id`이고 기기가 같은 줄). 없으면 `null` */
export async function findSourceCamera(db: DbExecutor, incidentId: string, deviceId: string, eventId: string) {
  const [row] = await db
    .select({ eventType: incidentDevices.eventType, detectedAt: incidentDevices.detectedAt })
    .from(incidentDevices)
    .where(and(eq(incidentDevices.incidentId, incidentId), eq(incidentDevices.deviceId, deviceId), eq(incidentDevices.eventId, eventId)))
    .limit(1);
  return row ?? null;
}

export async function insertIncident(db: DbExecutor, values: IncidentInsert) {
  const [row] = await db.insert(incidents).values(values).returning();
  if (!row) {
    throw new Error("사건을 만들지 못했습니다");
  }
  return row;
}

export async function insertIncidentDevice(db: DbExecutor, values: typeof incidentDevices.$inferInsert): Promise<void> {
  await db.insert(incidentDevices).values(values);
}

/** 원래 사건의 직전 10초 좌표를 새 사건으로 모두 복사합니다(F-INC-09, 부록 B 203번). 복사한 줄 수를 돌려줍니다. */
export async function copyClips(db: DbExecutor, fromIncidentId: string, toIncidentId: string): Promise<number> {
  const clips = await db
    .select({
      deviceId: incidentClips.deviceId,
      fps: incidentClips.fps,
      startAt: incidentClips.startAt,
      frames: incidentClips.frames,
      schemaVersion: incidentClips.schemaVersion,
      landmarkModel: incidentClips.landmarkModel,
    })
    .from(incidentClips)
    .where(eq(incidentClips.incidentId, fromIncidentId))
    .orderBy(asc(incidentClips.startAt));
  if (clips.length > 0) {
    await db.insert(incidentClips).values(clips.map((clip) => ({ ...clip, incidentId: toIncidentId })));
  }
  return clips.length;
}

/**
 * 원래 사건의 결과 분류를 "기타"로 바꿉니다(F-INC-09 3번). 상태는 `DISMISSED` 그대로 두고, 그 상태일 때만 바꿉니다(조건부 업데이트).
 * 오탐 사유는 결과가 오탐일 때만 값이 있으므로 비웁니다(06장 3-4 `falseAlarmReason`). 바뀐 행이 없으면 false.
 */
export async function markOriginalReopened(db: DbExecutor, input: { incidentId: string; by: string; at: Date }): Promise<boolean> {
  const rows = await db
    .update(incidents)
    .set({ outcome: "OTHER", falseAlarmReason: null, outcomeBy: input.by, outcomeAt: input.at })
    .where(and(eq(incidents.id, input.incidentId), eq(incidents.status, "DISMISSED")))
    .returning({ id: incidents.id });
  return rows.length > 0;
}
