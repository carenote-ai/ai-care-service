import { randomUUID } from "node:crypto";
import { idempotencyKey, type QueueMessage } from "@ai-care/contracts";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { createIncidentClosedHandler } from "../escalation/incident-closed.js";
import { createLogger } from "../logger.js";
import { createHandlerRegistry, pollQueueOnce } from "../queue/consumer-loop.js";
import { createEnvelope } from "../queue/envelope.js";
import type { ReceivedMessage } from "../queue/sqs.js";
import { setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createIncident, createRecipient, createUser } from "../queue/test-fixtures.js";
import { decideIncidentModeKeep } from "./incident-mode.js";
import { createDbModeConditions } from "./incident-mode-stop.js";
import { createCloseLiveView, createLinkExpireHandler, createLiveRoomCloseHandler } from "./live-room.js";
import { createLiveKitRoomService, type LiveKitRoomService } from "./livekit.js";

// 실시간 열람 닫기 (명세 03 F-LIVE-01 4·5번, F-LIVE-03 5번, 이슈 #182). `TEST_DB_URL`이 있을 때만 돕니다.
// 화면·기기로 나가는 것은 서버 사이 전달 채널(Redis)에 낸 메시지로 확인합니다. LiveKit은 가짜 방 지우기로 확인합니다.

const { devices, incidentEvents, incidents, liveRooms, recipients } = schema;
const silent = createLogger({ service: "test", write: () => undefined });

interface Published {
  kind: string;
  type?: string;
  incidentId?: string;
  reason?: string;
  deviceIds?: string[];
  payload?: Record<string, unknown>;
}

describe.skipIf(!TEST_DB_URL)("실시간 열람 닫기 (#182)", () => {
  let env: QueueTestEnv;
  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });

  function fakeRedis() {
    const published: Published[] = [];
    return { published, redis: { publish: async (_channel: string, message: string) => void published.push(JSON.parse(message) as Published) } };
  }
  function fakeRooms(options: { fail?: boolean } = {}) {
    const deleted: string[] = [];
    const rooms: LiveKitRoomService = {
      async deleteRoom(name) {
        if (options.fail) throw new Error("미디어 서버 내려감");
        deleted.push(name);
      },
    };
    return { deleted, rooms };
  }
  const liveClosed = (published: Published[]) => published.filter((m) => m.kind === "LIVE_CLOSED");
  const commands = (published: Published[], type: string) => published.filter((m) => m.kind === "DEVICE_COMMAND" && m.type === type);

  /** 진행 중인 사건 하나와 열람 방(만료 `expiresInSec`초 뒤), 감지 기기 1대 */
  async function world(options: { status: "NOTIFYING_1ST" | "RECOVERY_PENDING" | "RESOLVED"; expiresInSec: number; isVideoEnabled?: boolean }) {
    const { agency } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    const [device] = await env.db
      .insert(devices)
      .values({ recipientId: recipient.id, location: "BEDROOM", label: "안방", status: "ACTIVE", tokenId: randomUUID(), appVersion: "0.1.0" })
      .returning({ id: devices.id });
    const incident = await createIncident(env.db, recipient.id, options.status);
    await env.db.insert(incidentEvents).values({ incidentId: incident.id, kind: "MODE_STARTED", detail: {}, occurredAt: new Date(Date.now() - 60_000) });
    const expiresAt = new Date(Math.floor(Date.now() / 1000) * 1000 + options.expiresInSec * 1000);
    const [room] = await env.db
      .insert(liveRooms)
      .values({ incidentId: incident.id, roomName: `incident-${incident.id}`, openedAt: new Date(Date.now() - 600_000), expiresAt, isVideoEnabled: options.isVideoEnabled ?? true })
      .returning();
    return { incident, recipient, room: room!, deviceId: device!.id };
  }

  function expireMessage(type: "LINK_EXPIRE" | "LIVE_ROOM_CLOSE", room: { id: string; incidentId: string }, expectedExpiresAt: Date): QueueMessage {
    const iso = expectedExpiresAt.toISOString();
    return createEnvelope({
      type,
      idempotencyKey: type === "LINK_EXPIRE" ? idempotencyKey.linkExpire(room.id, iso) : idempotencyKey.liveRoomClose(room.id, iso),
      traceId: randomUUID(),
      incidentId: room.incidentId,
      payload: { liveRoomId: room.id, expectedExpiresAt: iso },
    });
  }

  async function deliver(message: QueueMessage, redis: ReturnType<typeof fakeRedis>["redis"], rooms: LiveKitRoomService | null) {
    const received: ReceivedMessage = { sqsMessageId: randomUUID(), receiptHandle: "h", body: JSON.stringify(message), receiveCount: 1 };
    const conditions = createDbModeConditions(env.db);
    return pollQueueOnce({
      db: env.db,
      sqs: { receive: async () => [received], delete: async () => undefined },
      queue: "EMERGENCY",
      logger: silent,
      handler: createHandlerRegistry({
        LINK_EXPIRE: createLinkExpireHandler({ db: env.db, redis, conditions, logger: silent }),
        LIVE_ROOM_CLOSE: createLiveRoomCloseHandler({ db: env.db, redis, rooms, logger: silent }),
        INCIDENT_CLOSED: createIncidentClosedHandler({ db: env.db, redis, conditions, logger: silent, closeLiveView: createCloseLiveView({ db: env.db, redis, rooms, logger: silent }) }),
      }),
    });
  }
  const roomOf = async (id: string) => (await env.db.select().from(liveRooms).where(eq(liveRooms.id, id)))[0]!;
  const modeStopped = async (incidentId: string) =>
    (await env.db.select({ id: incidentEvents.id }).from(incidentEvents).where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, "MODE_STOPPED")))).length;

  it("열람 시간이 끝나면 방이 닫히고 구독한 화면에 LIVE_CLOSED(TIME_OVER)가 간다. 체인이 진행 중이면 사건 모드는 유지된다", async () => {
    const w = await world({ status: "NOTIFYING_1ST", expiresInSec: -1 });
    const { published, redis } = fakeRedis();
    expect(await deliver(expireMessage("LINK_EXPIRE", w.room, w.room.expiresAt), redis, null)).toEqual(["PROCESSED"]);

    const room = await roomOf(w.room.id);
    expect(room.closedAt).not.toBeNull();
    expect(room.closeReason).toBe("TIME_OVER");
    expect(liveClosed(published)).toEqual([expect.objectContaining({ incidentId: w.incident.id, reason: "TIME_OVER" })]);
    expect(commands(published, "INCIDENT_MODE_STOP")).toHaveLength(0);
    expect(await modeStopped(w.incident.id)).toBe(0);
  });

  it("체인이 멈춘 사건은 열람 시간이 끝나면 사건 모드도 끝난다", async () => {
    const w = await world({ status: "RECOVERY_PENDING", expiresInSec: -1 });
    const { published, redis } = fakeRedis();
    await deliver(expireMessage("LINK_EXPIRE", w.room, w.room.expiresAt), redis, null);
    expect(commands(published, "INCIDENT_MODE_STOP")).toEqual([expect.objectContaining({ deviceIds: [w.deviceId] })]);
    expect(await modeStopped(w.incident.id)).toBe(1);
  });

  it("열려 있는 열람 방은 사건 모드 유지 조건(LIVE_VIEW)이다", async () => {
    const w = await world({ status: "RECOVERY_PENDING", expiresInSec: 300 });
    const decision = await decideIncidentModeKeep(createDbModeConditions(env.db), w.incident, new Date());
    expect(decision).toEqual({ keep: true, reasons: ["LIVE_VIEW"] });
  });

  it("연장된 방의 지난 만료 메시지는 버린다(방·영상 방 그대로)", async () => {
    const w = await world({ status: "NOTIFYING_1ST", expiresInSec: 300 });
    const oldExpiry = new Date(w.room.expiresAt.getTime() - 300_000);
    const { published, redis } = fakeRedis();
    const { deleted, rooms } = fakeRooms();
    expect(await deliver(expireMessage("LINK_EXPIRE", w.room, oldExpiry), redis, rooms)).toEqual(["PROCESSED"]);
    expect(await deliver(expireMessage("LIVE_ROOM_CLOSE", w.room, oldExpiry), redis, rooms)).toEqual(["PROCESSED"]);
    expect((await roomOf(w.room.id)).closedAt).toBeNull();
    expect(published).toHaveLength(0);
    expect(deleted).toHaveLength(0);
  });

  it("LIVE_ROOM_CLOSE는 LiveKit 방을 지우고 감지 기기에 STREAM_STOP을 보낸다. 미디어 서버가 실패하면 다시 시도하게 실패로 둔다", async () => {
    const w = await world({ status: "NOTIFYING_1ST", expiresInSec: -1 });
    const { published, redis } = fakeRedis();
    const { deleted, rooms } = fakeRooms();
    expect(await deliver(expireMessage("LIVE_ROOM_CLOSE", w.room, w.room.expiresAt), redis, rooms)).toEqual(["PROCESSED"]);
    expect(deleted).toEqual([w.room.roomName]);
    expect(commands(published, "STREAM_STOP")).toEqual([expect.objectContaining({ deviceIds: [w.deviceId], payload: { roomName: w.room.roomName } })]);

    const other = await world({ status: "NOTIFYING_1ST", expiresInSec: -1 });
    const failing = fakeRooms({ fail: true });
    expect(await deliver(expireMessage("LIVE_ROOM_CLOSE", other.room, other.room.expiresAt), redis, failing.rooms)).toEqual(["FAILED"]);
  });

  it("LiveKit이 꺼져 있어 연결이 거부돼도 LIVE_ROOM_CLOSE는 처리되고 감지 기기에 STREAM_STOP이 간다(#1144)", async () => {
    const w = await world({ status: "NOTIFYING_1ST", expiresInSec: -1 });
    const { published, redis } = fakeRedis();
    let calls = 0;
    const rooms = createLiveKitRoomService(
      { url: "ws://livekit.test:7880", publicUrl: "ws://livekit.test:7880", apiKey: "test-key", apiSecret: "test-secret-0123456789abcdef" },
      {
        fetch: (async () => {
          calls += 1;
          throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
        }) as unknown as typeof fetch,
      },
    );
    expect(await deliver(expireMessage("LIVE_ROOM_CLOSE", w.room, w.room.expiresAt), redis, rooms)).toEqual(["PROCESSED"]);
    expect(calls).toBe(1);
    expect(commands(published, "STREAM_STOP")).toEqual([expect.objectContaining({ deviceIds: [w.deviceId], payload: { roomName: w.room.roomName } })]);
  });

  it("영상이 꺼진 방은 지울 영상 방이 없다", async () => {
    const w = await world({ status: "NOTIFYING_1ST", expiresInSec: -1, isVideoEnabled: false });
    const { published, redis } = fakeRedis();
    const { deleted, rooms } = fakeRooms();
    await deliver(expireMessage("LIVE_ROOM_CLOSE", w.room, w.room.expiresAt), redis, rooms);
    expect(deleted).toHaveLength(0);
    expect(commands(published, "STREAM_STOP")).toHaveLength(0);
  });

  it("사건이 끝나면 남은 시간과 관계없이 방을 닫고 LIVE_CLOSED(INCIDENT_CLOSED)를 보내며 영상 방을 지운다", async () => {
    const w = await world({ status: "RESOLVED", expiresInSec: 300 });
    const { published, redis } = fakeRedis();
    const { deleted, rooms } = fakeRooms();
    const message = createEnvelope({
      type: "INCIDENT_CLOSED",
      idempotencyKey: idempotencyKey.incidentClosed(w.incident.id),
      traceId: randomUUID(),
      incidentId: w.incident.id,
      payload: { incidentId: w.incident.id },
    });
    expect(await deliver(message, redis, rooms)).toEqual(["PROCESSED"]);
    const room = await roomOf(w.room.id);
    expect(room.closeReason).toBe("INCIDENT_CLOSED");
    expect(liveClosed(published)).toEqual([expect.objectContaining({ incidentId: w.incident.id, reason: "INCIDENT_CLOSED" })]);
    expect(deleted).toEqual([w.room.roomName]);

    // 그 뒤 원래 만료 시각의 메시지가 와도 다시 알리지 않는다(이미 사건 종료로 닫힘).
    const after = fakeRedis();
    await deliver(expireMessage("LINK_EXPIRE", w.room, w.room.expiresAt), after.redis, rooms);
    expect(liveClosed(after.published)).toHaveLength(0);
    expect((await roomOf(w.room.id)).closeReason).toBe("INCIDENT_CLOSED");
  });

  it("사건 종료 때 미디어 서버가 내려가 있어도 종료 후처리는 끝난다", async () => {
    const w = await world({ status: "RESOLVED", expiresInSec: 300 });
    const { published, redis } = fakeRedis();
    const message = createEnvelope({
      type: "INCIDENT_CLOSED",
      idempotencyKey: idempotencyKey.incidentClosed(w.incident.id),
      traceId: randomUUID(),
      incidentId: w.incident.id,
      payload: { incidentId: w.incident.id },
    });
    expect(await deliver(message, redis, fakeRooms({ fail: true }).rooms)).toEqual(["PROCESSED"]);
    expect((await roomOf(w.room.id)).closeReason).toBe("INCIDENT_CLOSED");
    expect(liveClosed(published)).toHaveLength(1);
    expect(await env.db.select({ id: incidents.id }).from(incidents).where(eq(incidents.id, w.incident.id))).toHaveLength(1);
  });

  it("아무도 열람하지 않아 방 행이 없어도, 영상에 동의한 대상자의 사건이 끝나면 감지 기기에 STREAM_STOP을 보내고 영상 방을 지운다 (#185)", async () => {
    const { agency } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    await env.db.update(recipients).set({ liveVideoConsentedAt: new Date() }).where(eq(recipients.id, recipient.id));
    const [device] = await env.db
      .insert(devices)
      .values({ recipientId: recipient.id, location: "BEDROOM", label: "안방", status: "ACTIVE", tokenId: randomUUID(), appVersion: "0.1.0" })
      .returning({ id: devices.id });
    const incident = await createIncident(env.db, recipient.id, "RESOLVED");
    const closed = (id: string) =>
      createEnvelope({ type: "INCIDENT_CLOSED", idempotencyKey: idempotencyKey.incidentClosed(id), traceId: randomUUID(), incidentId: id, payload: { incidentId: id } });

    const { published, redis } = fakeRedis();
    const { deleted, rooms } = fakeRooms();
    expect(await deliver(closed(incident.id), redis, rooms)).toEqual(["PROCESSED"]);
    expect(commands(published, "STREAM_STOP")).toEqual([expect.objectContaining({ deviceIds: [device!.id], payload: { roomName: `incident-${incident.id}` } })]);
    expect(deleted).toEqual([`incident-${incident.id}`]);

    // 동의하지 않은 대상자면 보낸 영상이 없으므로 멈출 것도 지울 방도 없다.
    const other = await createRecipient(env.db, agency.id);
    await env.db.update(recipients).set({ liveVideoConsentedAt: null }).where(eq(recipients.id, other.id));
    const plain = await createIncident(env.db, other.id, "RESOLVED");
    const second = fakeRedis();
    const secondRooms = fakeRooms();
    expect(await deliver(closed(plain.id), second.redis, secondRooms.rooms)).toEqual(["PROCESSED"]);
    expect(commands(second.published, "STREAM_STOP")).toHaveLength(0);
    expect(secondRooms.deleted).toEqual([]);
  });
});
