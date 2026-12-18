import type { IncidentStatus } from "@ai-care/contracts";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import type { LiveRoomRow } from "@ai-care/shared/realtime";
import { and, eq, sql } from "drizzle-orm";

// 실시간 열람(#182)이 읽고 쓰는 표: `live_rooms`(사건당 1행), 사건·대상자의 열람 판단 값.

const { incidents, liveRooms, recipients } = schema;

export interface LiveIncident {
  id: string;
  recipientId: string;
  status: IncidentStatus;
  currentStep: number | null;
  /** 1차 알림을 보낸 시각. 열람 시간의 시작입니다(F-LIVE-01 1번). 아직 보내지 않았으면 `null`. */
  step1NotifiedAt: Date | null;
  /** 대상자의 실시간 영상 동의 시각(없으면 미동의) */
  liveVideoConsentedAt: Date | null;
  /** 보호자 공유 알림이 켜져 있는지 */
  isGuardianAlertEnabled: boolean;
  /** 사건을 처음 만들 때의 추적 ID(요청 추적 ID가 없는 곳에서 씀) */
  traceId: string;
}

const incidentColumns = {
  id: incidents.id,
  recipientId: incidents.recipientId,
  status: incidents.status,
  currentStep: incidents.currentStep,
  step1NotifiedAt: incidents.step1NotifiedAt,
  liveVideoConsentedAt: recipients.liveVideoConsentedAt,
  isGuardianAlertEnabled: recipients.isGuardianAlertEnabled,
  traceId: incidents.traceId,
};

export async function findLiveIncident(db: DbExecutor, incidentId: string, options: { lock?: boolean } = {}): Promise<LiveIncident | null> {
  const query = db.select(incidentColumns).from(incidents).innerJoin(recipients, eq(recipients.id, incidents.recipientId)).where(eq(incidents.id, incidentId)).limit(1);
  const [row] = options.lock ? await query.for("update", { of: incidents }) : await query;
  return row ?? null;
}

export type LiveRoom = LiveRoomRow & { extendCount: number };

const roomColumns = {
  id: liveRooms.id,
  incidentId: liveRooms.incidentId,
  roomName: liveRooms.roomName,
  expiresAt: liveRooms.expiresAt,
  closedAt: liveRooms.closedAt,
  closeReason: liveRooms.closeReason,
  isVideoEnabled: liveRooms.isVideoEnabled,
  extendCount: liveRooms.extendCount,
};

export async function findRoomByIncident(db: DbExecutor, incidentId: string): Promise<LiveRoom | null> {
  const [row] = await db.select(roomColumns).from(liveRooms).where(eq(liveRooms.incidentId, incidentId)).limit(1);
  return row ?? null;
}

export async function findRoomByName(db: DbExecutor, roomName: string): Promise<LiveRoom | null> {
  const [row] = await db.select(roomColumns).from(liveRooms).where(eq(liveRooms.roomName, roomName)).limit(1);
  return row ?? null;
}

/** 방 행을 만듭니다. 같은 사건의 행이 이미 있으면(동시에 두 사람이 처음 열람) 만들지 않고 null. */
export async function insertRoom(
  db: DbExecutor,
  input: { incidentId: string; roomName: string; openedAt: Date; expiresAt: Date; isVideoEnabled: boolean },
): Promise<LiveRoom | null> {
  const [row] = await db.insert(liveRooms).values(input).onConflictDoNothing({ target: liveRooms.incidentId }).returning(roomColumns);
  return row ?? null;
}

/**
 * 연장: 닫히지 않았고 연장 횟수가 읽은 값 그대로일 때만 만료 시각을 바꾸고 횟수를 하나 올립니다(조건부 업데이트). 바꿨으면 true.
 */
export async function extendRoom(db: DbExecutor, input: { liveRoomId: string; expectedExtendCount: number; expiresAt: Date }): Promise<boolean> {
  const rows = await db
    .update(liveRooms)
    .set({ expiresAt: input.expiresAt, extendCount: sql`${liveRooms.extendCount} + 1` })
    .where(and(eq(liveRooms.id, input.liveRoomId), eq(liveRooms.extendCount, input.expectedExtendCount), sql`${liveRooms.closedAt} IS NULL`))
    .returning({ id: liveRooms.id });
  return rows.length > 0;
}

/** DB 시각. 트랜잭션 안에서는 트랜잭션을 연 시각입니다. */
export async function dbNow(db: DbExecutor): Promise<Date> {
  const { rows } = await db.execute<{ now: string | Date }>(sql`select now() as now`);
  return new Date(rows[0]!.now);
}
