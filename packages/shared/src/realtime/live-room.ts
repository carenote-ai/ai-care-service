import { LiveRoomExpirePayload, type LiveClosedReason, type QueueMessage } from "@ai-care/contracts";
import { and, eq, isNull, sql } from "drizzle-orm";
import { incidents, liveRooms, recipients } from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import type { MessageHandler } from "../queue/consumer.js";
import type { DbExecutor, OutboxDatabase } from "../queue/outbox.js";
import { REALTIME_CHANNEL, type RealtimeBusMessage } from "./bus.js";
import { findActiveRecipientDevices, publishDeviceCommand, stopIncidentModeIfDone } from "./incident-mode-stop.js";
import type { ModeKeepConditions } from "./incident-mode.js";
import { liveRoomNameOf, type LiveKitRoomService } from "./livekit.js";
import type { RedisLike } from "./redis.js";

// 실시간 열람 닫기 (명세 03 F-LIVE-01 4·5번, F-LIVE-03 5번, 06장 4 `LINK_EXPIRE`·`LIVE_ROOM_CLOSE`, 이슈 #182). 긴급 워커가 처리합니다.
//
// - `LINK_EXPIRE`: 열람 시간이 끝남 → 방 행을 닫고(`close_reason` `TIME_OVER`) 구독한 화면에 `LIVE_CLOSED`를 보내 구독을 끊습니다.
//   그 뒤 사건 모드 유지 판정을 다시 해, 체인도 멈췄으면 사건 모드를 끝냅니다(체인이 진행 중이면 유지, #101).
// - `LIVE_ROOM_CLOSE`: 영상 방을 LiveKit에서 지우고(붙은 시청·송출 연결이 끊김) 감지 기기에 `STREAM_STOP`을 보냅니다.
// - 둘 다 꺼냈을 때 방의 만료 시각이 `expectedExpiresAt`보다 뒤면(그 사이 연장됨) 아무것도 하지 않고 버립니다.
// - 사건 종료(`INCIDENT_CLOSED`, #134)는 `createCloseLiveView`로 남은 시간과 관계없이 즉시 닫습니다(`INCIDENT_CLOSED`).
// DLQ에 들어와도 119로 넘기지 않습니다(`dlq.ts`의 그 밖 종류). 방 이름 말고는 메시지·로그에 싣지 않습니다.

export interface LiveRoomRow {
  id: string;
  incidentId: string;
  roomName: string;
  expiresAt: Date;
  closedAt: Date | null;
  closeReason: string | null;
  isVideoEnabled: boolean;
}

const ROOM_COLUMNS = {
  id: liveRooms.id,
  incidentId: liveRooms.incidentId,
  roomName: liveRooms.roomName,
  expiresAt: liveRooms.expiresAt,
  closedAt: liveRooms.closedAt,
  closeReason: liveRooms.closeReason,
  isVideoEnabled: liveRooms.isVideoEnabled,
};

/**
 * 사건이 끝날 때 영상을 멈출 방 이름(#185). 방 행이 있으면 그 방, 없어도 대상자가 영상에 동의했으면 사건의 방 이름입니다.
 * 감지 기기 송출(`STREAM_START`)은 아무도 열람하지 않아 방 행이 없을 때도 시작하므로, 방 행만 보면 송출이 멈추지 않습니다.
 * 방 행이 있으면 영상 여부와 상관없이 그 방 이름입니다(#134 이전 동작 그대로). 방 행이 없고 동의하지 않은 대상자면 null(보낸 영상이 없음).
 */
export async function findStreamRoomName(db: Pick<DbExecutor, "select">, incidentId: string): Promise<string | null> {
  const [room] = await db.select({ roomName: liveRooms.roomName }).from(liveRooms).where(eq(liveRooms.incidentId, incidentId)).limit(1);
  if (room) return room.roomName;
  const [row] = await db
    .select({ consentedAt: recipients.liveVideoConsentedAt })
    .from(incidents)
    .innerJoin(recipients, eq(recipients.id, incidents.recipientId))
    .where(eq(incidents.id, incidentId))
    .limit(1);
  return row?.consentedAt ? liveRoomNameOf(incidentId) : null;
}

/** 열려 있는 구독을 닫으라고 API 서버들에 알립니다(Redis). 받은 서버가 그 사건을 구독한 연결에 `LIVE_CLOSED`를 보냅니다. */
export async function publishLiveClosed(redis: Pick<RedisLike, "publish">, input: { incidentId: string; reason: LiveClosedReason; traceId: string }): Promise<void> {
  const message: RealtimeBusMessage = { kind: "LIVE_CLOSED", incidentId: input.incidentId, reason: input.reason, traceId: input.traceId };
  await redis.publish(REALTIME_CHANNEL, JSON.stringify(message));
}

/**
 * 방 행을 닫습니다(이미 닫혀 있으면 그대로). `expectedExpiresAt`을 넘기면 만료 시각이 그 값 이하일 때만 닫습니다(연장된 방은 닫지 않음).
 * 닫았으면 true. 조건부 업데이트 한 번이라 만료 메시지와 연장·사건 종료가 동시에 와도 한쪽만 닫습니다.
 */
export async function closeLiveRoomRow(
  db: Pick<DbExecutor, "update">,
  input: { liveRoomId: string; reason: LiveClosedReason; expectedExpiresAt?: Date },
): Promise<boolean> {
  const conditions = [eq(liveRooms.id, input.liveRoomId), isNull(liveRooms.closedAt)];
  if (input.expectedExpiresAt) {
    conditions.push(sql`${liveRooms.expiresAt} <= ${input.expectedExpiresAt.toISOString()}::timestamptz`);
  }
  const rows = await db
    .update(liveRooms)
    .set({ closedAt: sql`now()`, closeReason: input.reason })
    .where(and(...conditions))
    .returning({ id: liveRooms.id });
  return rows.length > 0;
}

type ExpireSkip = { kind: "SKIP"; reason: "BAD_PAYLOAD" | "NOT_FOUND" | "EXTENDED" };
type ExpireHandled = { kind: "HANDLED"; incidentId: string };
export type LiveExpireResult = ExpireSkip | ExpireHandled;

async function findRoomForExpire(db: Pick<DbExecutor, "select">, message: QueueMessage): Promise<{ room: LiveRoomRow; expected: Date } | ExpireSkip> {
  const payload = LiveRoomExpirePayload.safeParse(message.payload);
  if (!payload.success) {
    return { kind: "SKIP", reason: "BAD_PAYLOAD" };
  }
  const [room] = await db.select(ROOM_COLUMNS).from(liveRooms).where(eq(liveRooms.id, payload.data.liveRoomId)).limit(1);
  if (!room) {
    return { kind: "SKIP", reason: "NOT_FOUND" };
  }
  const expected = new Date(payload.data.expectedExpiresAt);
  // 연장되면 만료 시각이 뒤로 갑니다. 이 메시지는 지난 만료라 버리고, 연장 때 넣은 새 메시지가 처리합니다.
  if (room.expiresAt.getTime() > expected.getTime()) {
    return { kind: "SKIP", reason: "EXTENDED" };
  }
  return { room, expected };
}

export interface LinkExpireDeps {
  db: OutboxDatabase;
  redis: Pick<RedisLike, "publish">;
  /** 사건 모드 유지 조건. `createDbModeConditions(db)`(열람 시간 포함)를 넘깁니다. */
  conditions: ModeKeepConditions;
  logger: Logger;
}

/** `LINK_EXPIRE`: 열람 권한 만료와 구독 종료. 다시 처리해도 같은 결과입니다(이미 닫힌 방은 `LIVE_CLOSED`만 다시 보냄). */
export function createLinkExpireHandler(deps: LinkExpireDeps): MessageHandler<LiveExpireResult, LiveExpireResult> {
  const { db, redis, conditions, logger } = deps;
  return {
    async execute(message) {
      const found = await findRoomForExpire(db, message);
      if ("kind" in found) {
        logger.info("열람 만료 메시지를 처리하지 않음", { traceId: message.traceId, reason: found.reason });
        return found;
      }
      const { room, expected } = found;
      const isClosedNow = await closeLiveRoomRow(db, { liveRoomId: room.id, reason: "TIME_OVER", expectedExpiresAt: expected });
      // 사건 종료로 먼저 닫혔으면 그쪽이 이미 `LIVE_CLOSED`(`INCIDENT_CLOSED`)를 보냈습니다.
      if (isClosedNow || room.closeReason === "TIME_OVER") {
        await publishLiveClosed(redis, { incidentId: room.incidentId, reason: "TIME_OVER", traceId: message.traceId });
      }
      // 열람 시간이 끝났으니 사건 모드 유지 조건을 다시 봅니다. 체인이 진행 중이면 유지합니다(F-LIVE-01, #101).
      const mode = await stopIncidentModeIfDone({ db, redis, conditions }, { incidentId: room.incidentId, traceId: message.traceId });
      logger.info("실시간 열람 시간 끝", { traceId: message.traceId, incidentId: room.incidentId, isClosedNow, isModeStopped: mode.stopped });
      return { kind: "HANDLED", incidentId: room.incidentId };
    },
    async commit(_tx, _message, result) {
      return result;
    },
  };
}

export interface LiveRoomCloseDeps {
  db: OutboxDatabase;
  redis: Pick<RedisLike, "publish">;
  /** LiveKit 방 지우기. 영상 기능이 꺼져 있으면(`null`) 지울 방이 없습니다. */
  rooms: LiveKitRoomService | null;
  logger: Logger;
}

/**
 * `LIVE_ROOM_CLOSE`: 영상 방 닫기. LiveKit 요청이 실패하면 던져 메시지가 다시 보이게 합니다(세 번 실패하면 DLQ, 119 없음).
 * 방 행은 `LINK_EXPIRE`가 닫으므로 여기서는 닫힌 행이어도 방 지우기를 합니다(두 메시지는 같은 시각에 오지만 순서는 정해져 있지 않음).
 */
export function createLiveRoomCloseHandler(deps: LiveRoomCloseDeps): MessageHandler<LiveExpireResult, LiveExpireResult> {
  const { db, redis, rooms, logger } = deps;
  return {
    async execute(message) {
      const found = await findRoomForExpire(db, message);
      if ("kind" in found) {
        logger.info("영상 방 닫기 메시지를 처리하지 않음", { traceId: message.traceId, reason: found.reason });
        return found;
      }
      await closeVideoRoom({ db, redis, rooms }, found.room, message.traceId);
      logger.info("영상 방 닫음", { traceId: message.traceId, incidentId: found.room.incidentId, isVideoEnabled: found.room.isVideoEnabled });
      return { kind: "HANDLED", incidentId: found.room.incidentId };
    },
    async commit(_tx, _message, result) {
      return result;
    },
  };
}

/** 영상 방을 지우고 대상자의 감지 기기에 `STREAM_STOP`을 보냅니다. 영상이 꺼진 방이면 아무것도 하지 않습니다. */
async function closeVideoRoom(deps: Pick<LiveRoomCloseDeps, "db" | "redis" | "rooms">, room: Pick<LiveRoomRow, "incidentId" | "roomName" | "isVideoEnabled">, traceId: string): Promise<void> {
  if (!room.isVideoEnabled) {
    return;
  }
  await deps.rooms?.deleteRoom(room.roomName);
  const recipientId = await findRecipientId(deps.db, room.incidentId);
  if (recipientId) {
    const targets = await findActiveRecipientDevices(deps.db, recipientId);
    await publishDeviceCommand(deps.redis, targets.map((d) => d.id), { type: "STREAM_STOP", payload: { roomName: room.roomName } }, traceId);
  }
}

async function findRecipientId(db: Pick<DbExecutor, "execute">, incidentId: string): Promise<string | null> {
  const { rows } = await db.execute<{ recipient_id: string }>(sql`SELECT recipient_id FROM incidents WHERE id = ${incidentId}`);
  return rows[0]?.recipient_id ?? null;
}

/**
 * 사건 종료 후처리(`INCIDENT_CLOSED`, #134)의 `closeLiveView` 자리에 넘기는 함수. 남은 시간과 관계없이 즉시 닫습니다(F-LIVE-01 5번).
 * 방 행을 `INCIDENT_CLOSED`로 닫고, 구독한 화면에 `LIVE_CLOSED`(`INCIDENT_CLOSED`)를 보내고, 영상 방을 지웁니다.
 * 영상 방 지우기가 실패해도 던지지 않습니다(미디어 서버가 내려가도 종료 후처리는 이어져야 함, F-LIVE-04). 실패는 로그로 남깁니다.
 */
export function createCloseLiveView(deps: LiveRoomCloseDeps): (input: { incidentId: string; traceId: string }) => Promise<void> {
  const { db, redis, logger } = deps;
  return async ({ incidentId, traceId }) => {
    const [room] = await db.select(ROOM_COLUMNS).from(liveRooms).where(eq(liveRooms.incidentId, incidentId)).limit(1);
    if (!room) {
      // 아무도 열람하지 않아 방 행이 없어도, 영상에 동의한 대상자면 감지 기기가 송출했을 수 있어 방을 지웁니다(#185, F-LIVE-03 5번).
      const roomName = deps.rooms ? await findStreamRoomName(db, incidentId) : null;
      if (roomName) {
        try {
          await deps.rooms?.deleteRoom(roomName);
        } catch (error) {
          logger.warn("사건 종료 때 영상 방을 지우지 못함", { traceId, incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
        }
      }
      return;
    }
    const isClosedNow = await closeLiveRoomRow(db, { liveRoomId: room.id, reason: "INCIDENT_CLOSED" });
    // 이미 열람 시간이 끝나 닫혔어도, 남은 구독이 없게 한 번 더 알립니다(받은 서버는 구독이 없으면 아무것도 하지 않음).
    await publishLiveClosed(redis, { incidentId, reason: "INCIDENT_CLOSED", traceId });
    try {
      // `STREAM_STOP`은 종료 후처리가 이미 보냈으므로 여기서는 방만 지웁니다.
      if (room.isVideoEnabled) {
        await deps.rooms?.deleteRoom(room.roomName);
      }
    } catch (error) {
      logger.warn("사건 종료 때 영상 방을 지우지 못함", { traceId, incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
    logger.info("사건 종료로 실시간 열람 닫음", { traceId, incidentId, isClosedNow });
  };
}
