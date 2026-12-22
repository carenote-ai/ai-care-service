import { randomUUID } from "node:crypto";
import { idempotencyKey, type QueueMessage } from "@ai-care/contracts";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { createLogger } from "../logger.js";
import { createHandlerRegistry, pollQueueOnce } from "../queue/consumer-loop.js";
import { createEnvelope } from "../queue/envelope.js";
import type { ReceivedMessage } from "../queue/sqs.js";
import { setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createIncident, createPushToken, createRecipient, createUser } from "../queue/test-fixtures.js";
import type { ModeKeepConditions } from "../realtime/incident-mode.js";
import { createDbModeConditions, stopIncidentModeIfDone } from "../realtime/incident-mode-stop.js";
import { createIncidentClosedHandler, enqueueIncidentReportOnce } from "./incident-closed.js";

// 사건 종료 후처리 `INCIDENT_CLOSED` (명세 03 F-INC-07, 이슈 #134 완료 조건). `TEST_DB_URL`이 있을 때만 돕니다.
// 기기 지시는 서버 사이 전달 채널(Redis)에 낸 메시지로 확인합니다(API 서버가 붙은 기기에 그대로 전함). 사람 이름은 모두 가상 값입니다.

const { devices, guardians, incidentEvents, incidents, liveRooms, notifications, outboxMessages, recipientAssignments, recipients, users } = schema;
const RECIPIENT_NAME = "테스트 대상자";
const CLOSER_NAME = "가상조치자박영희";
const silent = createLogger({ service: "test", write: () => undefined });

interface Published {
  kind: string;
  type?: string;
  deviceIds?: string[];
  payload: Record<string, unknown>;
}

describe.skipIf(!TEST_DB_URL)("사건 종료 후처리 (#134)", () => {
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
  const commands = (published: Published[], type: string) => published.filter((m) => m.kind === "DEVICE_COMMAND" && m.type === type);

  /** 1·2차 담당자, 보호자 1명, 감지 기기 2대, 끝난 사건. `closer`는 1차입니다. */
  async function world(options: { status: "RESOLVED" | "DISMISSED"; closeMethod: (typeof incidents.$inferInsert)["closeMethod"]; type?: "FALL" | "HELP_REQUEST" | "LYING_LONG"; isClosedByUser?: boolean; isGuardianAlertEnabled?: boolean; hasLiveRoom?: boolean }) {
    const { agency, user: first } = await createUser(env.db);
    await env.db.update(users).set({ name: CLOSER_NAME }).where(eq(users.id, first.id));
    const { user: second } = await createUser(env.db);
    const { user: guardian } = await createUser(env.db);
    await env.db.update(users).set({ role: "GUARDIAN" }).where(eq(users.id, guardian.id));
    const recipient = await createRecipient(env.db, agency.id);
    if (options.isGuardianAlertEnabled === false) {
      await env.db.update(recipients).set({ isGuardianAlertEnabled: false }).where(eq(recipients.id, recipient.id));
    }
    await env.db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient.id, userId: second.id, alertPriority: 2 },
    ]);
    await env.db.insert(guardians).values({ recipientId: recipient.id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
    for (const userId of [first.id, second.id, guardian.id]) {
      await createPushToken(env.db, userId);
    }
    const deviceRows = await env.db
      .insert(devices)
      .values([
        { recipientId: recipient.id, location: "BEDROOM", label: "안방", status: "ACTIVE", tokenId: randomUUID(), appVersion: "0.1.0" },
        { recipientId: recipient.id, location: "LIVING_ROOM", label: "거실", status: "ACTIVE", tokenId: randomUUID(), appVersion: "0.1.0" },
      ])
      .returning({ id: devices.id });
    const incident = await createIncident(env.db, recipient.id, options.status);
    await env.db
      .update(incidents)
      .set({
        type: options.type ?? "FALL",
        closeMethod: options.closeMethod,
        closedAt: new Date(),
        closedBy: options.isClosedByUser === false ? null : first.id,
        chainStoppedAt: new Date(),
      })
      .where(eq(incidents.id, incident.id));
    await env.db.insert(incidentEvents).values({ incidentId: incident.id, kind: "MODE_STARTED", detail: {}, occurredAt: new Date(Date.now() - 60_000) });
    if (options.hasLiveRoom !== false) {
      await env.db.insert(liveRooms).values({ incidentId: incident.id, roomName: `room-${incident.id}`, openedAt: new Date(), expiresAt: new Date(Date.now() + 600_000), isVideoEnabled: true });
    }
    return { incident, recipient, first, second, guardian, deviceIds: deviceRows.map((d) => d.id) };
  }

  function closedMessage(incident: { id: string; traceId: string }): QueueMessage {
    return createEnvelope({
      type: "INCIDENT_CLOSED",
      idempotencyKey: idempotencyKey.incidentClosed(incident.id),
      traceId: incident.traceId,
      incidentId: incident.id,
      payload: { incidentId: incident.id },
    });
  }

  async function deliver(message: QueueMessage, deps: { redis: ReturnType<typeof fakeRedis>["redis"]; conditions?: ModeKeepConditions; updated?: unknown[] }) {
    const received: ReceivedMessage = { sqsMessageId: randomUUID(), receiptHandle: "h", body: JSON.stringify(message), receiveCount: 1 };
    const handler = createIncidentClosedHandler({
      db: env.db,
      redis: deps.redis,
      conditions: deps.conditions ?? createDbModeConditions(),
      logger: silent,
      notifyIncidentUpdated: async (input) => void deps.updated?.push(input),
    });
    return pollQueueOnce({
      db: env.db,
      sqs: { receive: async () => [received], delete: async () => undefined },
      queue: "EMERGENCY",
      logger: silent,
      handler: createHandlerRegistry({ INCIDENT_CLOSED: handler }),
    });
  }

  const reportJobs = async (incidentId: string) =>
    (await env.db.select().from(outboxMessages).where(eq(outboxMessages.messageType, "REPORT_GENERATE"))).filter(
      (row) => (row.envelope as { incidentId: string | null }).incidentId === incidentId,
    );
  const modeEvents = (incidentId: string) =>
    env.db.select({ kind: incidentEvents.kind }).from(incidentEvents).where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, "MODE_STOPPED")));

  it("전화로 오탐을 닫은 사건: 영상(STREAM_STOP)과 사건 모드(INCIDENT_MODE_STOP)가 조치 즉시 모든 기기에 나간다", async () => {
    const w = await world({ status: "DISMISSED", closeMethod: "PHONE" });
    const { published, redis } = fakeRedis();
    const updated: unknown[] = [];

    expect(await deliver(closedMessage(w.incident), { redis, updated })).toEqual(["PROCESSED"]);

    const stream = commands(published, "STREAM_STOP");
    expect(stream).toHaveLength(1);
    expect(stream[0]).toMatchObject({ payload: { roomName: `room-${w.incident.id}` } });
    expect(stream[0]!.deviceIds!.sort()).toEqual([...w.deviceIds].sort());
    const mode = commands(published, "INCIDENT_MODE_STOP");
    expect(mode).toHaveLength(1);
    expect(mode[0]).toMatchObject({ payload: { incidentId: w.incident.id } });
    expect(mode[0]!.deviceIds!.sort()).toEqual([...w.deviceIds].sort());
    expect(await modeEvents(w.incident.id)).toHaveLength(1);
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({ incidentId: w.incident.id, status: "DISMISSED", isNew: false });
  });

  it("방문으로 끝냈지만 유지 조건이 남은 사건(가짜 조건): 영상은 바로 멈추고 사건 모드는 조건이 끝난 뒤에 한 번만 멈춘다", async () => {
    const w = await world({ status: "RESOLVED", closeMethod: "VISIT" });
    const { published, redis } = fakeRedis();
    let isResponding = true;
    const conditions: ModeKeepConditions = {
      async evaluate() {
        return { CHAIN: false, LIVE_VIEW: false, RESPONSE: isResponding, DISPATCH_CHECK: false, CLOSE_CHECK: false };
      },
    };

    await deliver(closedMessage(w.incident), { redis, conditions });
    expect(commands(published, "STREAM_STOP")).toHaveLength(1);
    expect(commands(published, "INCIDENT_MODE_STOP")).toHaveLength(0);
    expect(await modeEvents(w.incident.id)).toHaveLength(0);

    // 유지 조건이 끝나면 그 조건을 끝낸 쪽이 같은 함수를 부릅니다.
    isResponding = false;
    const first = await stopIncidentModeIfDone({ db: env.db, redis, conditions }, { incidentId: w.incident.id, traceId: w.incident.traceId });
    const again = await stopIncidentModeIfDone({ db: env.db, redis, conditions }, { incidentId: w.incident.id, traceId: w.incident.traceId });
    expect(first.stopped).toBe(true);
    expect(again.stopped).toBe(false);
    expect(commands(published, "INCIDENT_MODE_STOP")).toHaveLength(1);
    expect(await modeEvents(w.incident.id)).toHaveLength(1);
  });

  it("영상 방이 없는 사건에는 STREAM_STOP을 보내지 않는다(보낸 영상이 없음)", async () => {
    const w = await world({ status: "DISMISSED", closeMethod: "SCREEN_ONLY", hasLiveRoom: false });
    const { published, redis } = fakeRedis();
    await deliver(closedMessage(w.incident), { redis });
    expect(commands(published, "STREAM_STOP")).toHaveLength(0);
    expect(commands(published, "INCIDENT_MODE_STOP")).toHaveLength(1);
  });

  it("RESOLVED가 된 낙상 사건: 사건 보고서 작업이 아웃박스에 1건이고, 같은 메시지가 두 번 와도 1건이다", async () => {
    const w = await world({ status: "RESOLVED", closeMethod: "VISIT" });
    const { redis } = fakeRedis();
    const message = closedMessage(w.incident);

    expect(await deliver(message, { redis })).toEqual(["PROCESSED"]);
    expect(await deliver(message, { redis })).toEqual(["DUPLICATE"]);

    const jobs = await reportJobs(w.incident.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.queue).toBe("REPORT");
    expect(jobs[0]!.envelope).toMatchObject({
      type: "REPORT_GENERATE",
      idempotencyKey: idempotencyKey.reportGenerateIncident(w.incident.id, 1),
      payload: { reportType: "INCIDENT", incidentId: w.incident.id, revision: 1 },
    });
  });

  it("RESOLVED가 된 도움 요청 사건에도 사건 보고서 작업을 넣는다", async () => {
    const w = await world({ status: "RESOLVED", closeMethod: "CALL_119", type: "HELP_REQUEST" });
    const { redis } = fakeRedis();
    await deliver(closedMessage(w.incident), { redis });
    expect(await reportJobs(w.incident.id)).toHaveLength(1);
  });

  it("DISMISSED 사건, 새 사건으로 이어진 사건, 낙상 절차로 넘어가지 않은 누움 확인에는 사건 보고서 작업이 생기지 않는다", async () => {
    const { redis } = fakeRedis();
    const dismissed = await world({ status: "DISMISSED", closeMethod: "PHONE" });
    const continued = await world({ status: "RESOLVED", closeMethod: "NEW_INCIDENT", isClosedByUser: false });
    const lying = await world({ status: "RESOLVED", closeMethod: "VISIT", type: "LYING_LONG" });
    for (const w of [dismissed, continued, lying]) {
      expect(await deliver(closedMessage(w.incident), { redis })).toEqual(["PROCESSED"]);
      expect(await reportJobs(w.incident.id)).toHaveLength(0);
    }
  });

  it("낙상 절차(재확인)로 넘어간 누움 확인 사건은 RESOLVED면 사건 보고서 작업을 넣는다", async () => {
    const w = await world({ status: "RESOLVED", closeMethod: "VISIT", type: "LYING_LONG" });
    await env.db.update(incidents).set({ recheckStartedAt: new Date() }).where(eq(incidents.id, w.incident.id));
    const { redis } = fakeRedis();
    await deliver(closedMessage(w.incident), { redis });
    expect(await reportJobs(w.incident.id)).toHaveLength(1);
  });

  it("오탐 뒤 119 신고로 RESOLVED가 된 사건은 조치 쪽이 넣은 작업과 종료 후처리가 겹쳐도 1건이다", async () => {
    const w = await world({ status: "RESOLVED", closeMethod: "CALL_119" });
    const { redis } = fakeRedis();
    const input = { incidentId: w.incident.id, traceId: w.incident.traceId, type: "FALL", status: "RESOLVED" as const, closeMethod: "CALL_119" as const, recheckStartedAt: null, escalatedAt: null };
    expect(await env.outbox.transaction((ctx) => enqueueIncidentReportOnce(ctx, input))).toBe(true);
    await deliver(closedMessage(w.incident), { redis });
    expect(await env.outbox.transaction((ctx) => enqueueIncidentReportOnce(ctx, input))).toBe(false);
    expect(await reportJobs(w.incident.id)).toHaveLength(1);
  });

  it("조치하지 않은 쪽 담당자와 공유 알림을 켠 보호자에게 INCIDENT_CLOSED 알림 행이 생기고, 푸시 메시지에 이름이 없고 앱 안 문구에 끝낸 사람과 수단이 있다", async () => {
    const w = await world({ status: "RESOLVED", closeMethod: "VISIT" });
    const { redis } = fakeRedis();
    await deliver(closedMessage(w.incident), { redis });

    const rows = await env.db.select().from(notifications).where(and(eq(notifications.incidentId, w.incident.id), eq(notifications.type, "INCIDENT_CLOSED")));
    expect(rows.map((r) => r.userId).sort()).toEqual([w.second.id, w.guardian.id].sort());
    for (const row of rows) {
      expect(row).toMatchObject({ channel: "GENERAL", status: "QUEUED", step: null });
      expect(row.title).toBe(`[사건 종료] ${RECIPIENT_NAME} 님`);
      expect(row.body).toBe(`${RECIPIENT_NAME} 님 사건이 종료되었습니다. 끝낸 사람: ${CLOSER_NAME}, 수단: 방문`);
    }
    const pushes = (await env.db.select().from(outboxMessages).where(eq(outboxMessages.messageType, "PUSH_SEND"))).filter((o) =>
      rows.some((r) => (o.envelope as { payload: { notificationId: string } }).payload.notificationId === r.id),
    );
    expect(pushes).toHaveLength(2);
    for (const push of pushes) {
      expect((push.envelope as { payload: Record<string, unknown> }).payload).toMatchObject({ step: null, target: "GENERAL" });
      const text = JSON.stringify(push.envelope);
      expect(text).not.toContain(RECIPIENT_NAME);
      expect(text).not.toContain(CLOSER_NAME);
    }
  });

  it("공유 알림이 꺼진 대상자의 보호자와 끝낸 본인에게는 보내지 않는다", async () => {
    const w = await world({ status: "DISMISSED", closeMethod: "PHONE", isGuardianAlertEnabled: false });
    const { redis } = fakeRedis();
    await deliver(closedMessage(w.incident), { redis });
    const rows = await env.db.select().from(notifications).where(and(eq(notifications.incidentId, w.incident.id), eq(notifications.type, "INCIDENT_CLOSED")));
    expect(rows.map((r) => r.userId)).toEqual([w.second.id]);
  });

  it("끝낸 사람이 없는 자동 종료에는 종료 알림을 보내지 않는다", async () => {
    const w = await world({ status: "DISMISSED", closeMethod: "SCREEN_ONLY", isClosedByUser: false });
    const { redis } = fakeRedis();
    await deliver(closedMessage(w.incident), { redis });
    const rows = await env.db.select().from(notifications).where(and(eq(notifications.incidentId, w.incident.id), eq(notifications.type, "INCIDENT_CLOSED")));
    expect(rows).toHaveLength(0);
  });

  it("끝나지 않은 사건의 메시지는 아무것도 멈추지 않고 키만 남긴다", async () => {
    const { agency } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    const incident = await createIncident(env.db, recipient.id, "NOTIFYING_1ST");
    const { published, redis } = fakeRedis();
    expect(await deliver(closedMessage(incident), { redis })).toEqual(["PROCESSED"]);
    expect(published).toHaveLength(0);
    expect(await reportJobs(incident.id)).toHaveLength(0);
  });
  it("닫은 뒤 확인 중인 오탐 사건(다음 동작 CLOSE_CHECK)은 종료 후처리가 와도 사건 모드를 끄지 않고, 확인이 끝난 뒤에야 끈다(#135)", async () => {
    const w = await world({ status: "DISMISSED", closeMethod: "SCREEN_ONLY", hasLiveRoom: false });
    await env.db.update(incidents).set({ timerPhase: "CLOSE_CHECK", timerDueAt: new Date(Date.now() + 30_000) }).where(eq(incidents.id, w.incident.id));
    const { published, redis } = fakeRedis();

    await deliver(closedMessage(w.incident), { redis });
    expect(commands(published, "INCIDENT_MODE_STOP")).toHaveLength(0);
    expect(await modeEvents(w.incident.id)).toHaveLength(0);

    // 확인이 끝나 다음 동작이 비워지면 같은 판정(`createDbModeConditions`)이 한 번 끕니다.
    await env.db.update(incidents).set({ timerPhase: null, timerDueAt: null }).where(eq(incidents.id, w.incident.id));
    const stopped = await stopIncidentModeIfDone({ db: env.db, redis, conditions: createDbModeConditions(env.db) }, { incidentId: w.incident.id, traceId: w.incident.traceId });
    expect(stopped.stopped).toBe(true);
    expect(commands(published, "INCIDENT_MODE_STOP")).toHaveLength(1);
    expect(await modeEvents(w.incident.id)).toHaveLength(1);
  });

  it("연결이 하나뿐인 풀에서도 사건 모드 중지 판정이 멈추지 않는다(트랜잭션 연결로 열람 시간을 봄)", async () => {
    const w = await world({ status: "RESOLVED", closeMethod: "VISIT", hasLiveRoom: false });
    const { redis } = fakeRedis();
    // 트랜잭션이 연결을 쥔 채 같은 풀에서 하나 더 기다리면 여기서 시간 초과로 실패합니다.
    const pool = new pg.Pool({ connectionString: env.tmp.pool.options.connectionString, max: 1, connectionTimeoutMillis: 2000 });
    pool.on("error", () => undefined);
    try {
      const db = drizzle(pool, { schema });
      const stopped = await stopIncidentModeIfDone({ db, redis, conditions: createDbModeConditions(db) }, { incidentId: w.incident.id, traceId: w.incident.traceId });
      expect(stopped.stopped).toBe(true);
    } finally {
      await pool.end();
    }
  });

  it("출동 확인 중(DISPATCH_CHECK)과 출동 확인 끝의 119 보류·재확인(DISPATCH_NO_REPLY) 중인 끝난 사건은 사건 모드를 유지한다(#135)", async () => {
    const asked = await world({ status: "RESOLVED", closeMethod: "VISIT", hasLiveRoom: false });
    await env.db.update(incidents).set({ timerPhase: "DISPATCH_CHECK", timerDueAt: new Date(Date.now() + 60_000) }).where(eq(incidents.id, asked.incident.id));
    const held = await world({ status: "RESOLVED", closeMethod: "VISIT", hasLiveRoom: false });
    await env.db.update(incidents).set({ timerPhase: "RECHECK", callHoldReason: "DISPATCH_NO_REPLY", timerDueAt: new Date(Date.now() + 60_000) }).where(eq(incidents.id, held.incident.id));
    const { published, redis } = fakeRedis();

    await deliver(closedMessage(asked.incident), { redis });
    await deliver(closedMessage(held.incident), { redis });
    expect(commands(published, "INCIDENT_MODE_STOP")).toHaveLength(0);

    // 일반 119 보류(`DAILY_CAP` 등 `DISPATCH_NO_REPLY`가 아님)는 유지하지 않습니다.
    const other = await world({ status: "RESOLVED", closeMethod: "VISIT", hasLiveRoom: false });
    await env.db.update(incidents).set({ timerPhase: "RECHECK", callHoldReason: "DAILY_CAP", timerDueAt: new Date(Date.now() + 60_000) }).where(eq(incidents.id, other.incident.id));
    await deliver(closedMessage(other.incident), { redis });
    expect(commands(published, "INCIDENT_MODE_STOP")).toHaveLength(1);
  });
});
