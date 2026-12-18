import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { and, desc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { POSE_LANDMARKS, type Role } from "@ai-care/contracts";
import { createLogger, FakePushSender, loadConfig, type OpsAlertInput } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox } from "@ai-care/shared/queue";
import {
  createMemoryRedisHub,
  isDeviceConnected,
  judgmentKey,
  latestFrameKey,
  readIncidentJudgment,
  readLatestFrame,
  readPostureSummaries,
  SKELETON_TTL_SEC,
  type LiveKitConfig,
  type ModeKeepCondition,
  type ModeKeepConditions,
  type RedisLike,
} from "@ai-care/shared/realtime";
import { buildApp } from "../app.js";
import { createDeviceTokenVerifier, signDeviceToken } from "../devices/device-token.js";
import { createRealtime, type Realtime } from "./index.js";
import { AUTH_TIMEOUT_SEC, CLOSE } from "./gateway.js";
import { RECHECK_REPEAT_REJECTION_COUNT } from "./recheck.service.js";
import { createFakeScheduler } from "./scheduler.js";
import { createUserTokenVerifier, signUserToken } from "./user-token.js";

// 이슈 #101 완료 조건을 실제 PostgreSQL과 실제 WebSocket으로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다.
// Redis는 메모리 가짜(서버 2대가 같은 저장소·pub/sub을 씁니다), FCM은 가짜 발송기, 시계는 가짜 시계입니다.
// 시간·횟수는 설정 파일의 값으로 계산합니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const STALE_MS = config.alert.recheck_stale_sec * 1000;
const HOLD_MS = config.alert.recovery_hold_sec * 1000;
const SECRET = randomBytes(24).toString("hex");
const logger = createLogger({ service: "test", write: () => undefined });
/** 실시간 쪽(재확인 좌표 거부)이 보낸 운영 알림. 보안 이벤트 몰림(#406)을 봅니다. */
const realtimeOpsAlerts: OpsAlertInput[] = [];
const sendRealtimeOpsAlert = async (input: OpsAlertInput) => {
  realtimeOpsAlerts.push(input);
  return { status: "SENT" as const, attempts: 1 };
};
const { agencies, auditLogs, devices, guardians, incidentEvents, incidents, liveRooms, outboxMessages, recipientAssignments, recipients, users } = schema;
/** 영상 송출 지시(#185)를 보려고 켠 LiveKit 설정. 시험용 가짜 키입니다. 영상에 동의한 대상자에게만 지시가 나갑니다. */
const LIVEKIT: LiveKitConfig = { url: "ws://livekit.test:7880", publicUrl: "wss://media.example.test", apiKey: "test-key", apiSecret: "test-secret-0123456789abcdef" };
const decodeJwt = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Db = ReturnType<typeof drizzle<typeof schema>>;

interface Message {
  type: string;
  payload: Record<string, unknown>;
  traceId: string;
}

const eventually = async <T>(fn: () => Promise<T | undefined | false> | T | undefined | false, what: string, timeoutMs = 2000): Promise<T> => {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) {
      return value;
    }
    if (Date.now() > until) {
      throw new Error(`기다린 일이 일어나지 않음: ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const quiet = () => new Promise((resolve) => setTimeout(resolve, 60));

describe.skipIf(!TEST_DB_URL)("사건 모드 실시간 좌표 서버 (#101)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  const scheduler = createFakeScheduler();
  const hub = createMemoryRedisHub({ now: () => scheduler.now() });
  const push = new FakePushSender(logger);
  let conditions: Record<ModeKeepCondition, boolean>;
  const modeConditions: ModeKeepConditions = { evaluate: async () => conditions };
  const apps: Array<{ app: FastifyInstance; rt: Realtime; port: number }> = [];
  const clients: Client[] = [];
  let useDefaultConditions = false;

  class Client {
    readonly messages: Message[] = [];
    closed: { code: number; reason: string } | null = null;
    private constructor(private readonly ws: WebSocket) {
      ws.on("message", (data) => {
        const message = JSON.parse(String(data)) as Message;
        this.messages.push(message);
        if (message.type === "PING") {
          this.send("PONG", {}); // 앱·기기처럼 서버 PING에 답합니다.
        }
      });
      ws.on("close", (code, reason) => {
        this.closed = { code, reason: String(reason) };
      });
    }
    static async open(port: number, path = "/api/v1/realtime"): Promise<Client> {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      const client = new Client(ws);
      clients.push(client);
      await new Promise<void>((resolve) => {
        ws.once("open", () => resolve());
        ws.once("close", () => resolve());
        ws.once("error", () => resolve());
      });
      return client;
    }
    /** `tsOffsetMs`: 기기 시계가 서버보다 얼마나 앞서거나 늦은지(받은 시각 10초 검사 시험용) */
    send(type: string, payload: object, tsOffsetMs = 0): void {
      this.ws.send(JSON.stringify({ type, ts: new Date(scheduler.now() + tsOffsetMs).toISOString(), traceId: randomUUID(), payload }));
    }
    of = (type: string) => this.messages.filter((m) => m.type === type);
    types = () => this.messages.map((m) => m.type);
    waitFor = (type: string, count = 1) => eventually(() => this.of(type).length >= count && this.of(type), `${type} ${count}건`);
    waitClosed = () => eventually(() => this.closed, "연결 닫힘") as Promise<{ code: number; reason: string }>;
    async authenticate(token: string): Promise<this> {
      this.send("AUTH", { token });
      await this.waitFor("AUTH_RESULT");
      return this;
    }
    close = () => this.ws.close();
  }

  const serverA = () => apps[0]!;
  const serverB = () => apps[1]!;
  /** 시계를 서버 PING 주기보다 짧게 끊어 보내며 PONG이 오갈 시간을 줍니다. */
  async function advanceStepwise(ms: number) {
    for (let left = ms; left > 0; ) {
      const step = Math.min(left, config.realtime.ws_ping_interval_sec * 1000 - 1);
      scheduler.advance(step);
      left -= step;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  }

  async function startServer(): Promise<{ app: FastifyInstance; rt: Realtime; port: number }> {
    const sent: string[] = [];
    const outbox = createOutbox({ db, sqs: { send: async (_queue, body) => void sent.push(body) }, config: config.outbox, logger });
    const rt = createRealtime({
      db,
      redis: hub.client(),
      config,
      logger,
      push,
      scheduler,
      verifyUserToken: createUserTokenVerifier(SECRET),
      verifyDeviceToken: createDeviceTokenVerifier(SECRET),
      sendOpsAlert: sendRealtimeOpsAlert,
      stream: { liveKit: LIVEKIT, outbox },
      conditions: {
        evaluate: (incident, now) => {
          if (useDefaultConditions) {
            return Promise.resolve({
              CHAIN: incident.status === "NOTIFYING_1ST" || incident.status === "NOTIFYING_2ND",
              LIVE_VIEW: false,
              RESPONSE: false,
              DISPATCH_CHECK: false,
              CLOSE_CHECK: false,
            });
          }
          return modeConditions.evaluate(incident, now);
        },
      },
    });
    const verifyDeviceToken = createDeviceTokenVerifier(SECRET);
    const app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      realtime: { gateway: rt.gateway, deviceState: { db, verifyDeviceToken, modes: rt.modes, rechecks: rt.rechecks } },
      deviceEvents: {
        db,
        outbox,
        config,
        resolveFallConfig: (version) => (version === "v-current" ? config.fall : null),
        verifyDeviceToken,
        sendOpsAlert: async () => ({ status: "SENT", attempts: 1 }),
        logger,
        realtime: rt.hooks,
      },
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    return { app, rt, port: (app.server.address() as AddressInfo).port };
  }

  beforeAll(async () => {
    dbName = `ai_care_test_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const url = new URL(TEST_DB_URL as string);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    // 정리 때 `DROP DATABASE … WITH (FORCE)`가 닫히는 중인 연결을 끊어도 시험이 실패하지 않게 합니다(#812).
    pool.on("error", () => {});
    await migrateUp(pool);
    db = drizzle(pool, { schema });
    apps.push(await startServer(), await startServer()); // API 서버 2대
  });

  afterAll(async () => {
    for (const client of clients) {
      client.close();
    }
    for (const server of apps) {
      await server.app.close();
    }
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(() => {
    conditions = { CHAIN: false, LIVE_VIEW: false, RESPONSE: false, DISPATCH_CHECK: false, CLOSE_CHECK: false };
    useDefaultConditions = false;
    push.setMode({ kind: "always-success" });
  });

  // ── 자료 ───────────────────────────────────────────────────────────────

  async function createUser(agencyId: string | null, role: "CARE_WORKER" | "GUARDIAN" | "ADMIN") {
    const [user] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: "가명사용자",
        phoneEnc: "test-only",
        role,
        status: "ACTIVE",
        agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    return user!;
  }

  type TestDevice = { id: string; token: string; tokenId: string; fcmToken: string | null };

  /** 대상자 1명, 1·2차 담당자, 보호자, 카메라 3대(안방·거실·부엌). 부엌 카메라만 FCM 토큰이 있습니다. */
  async function world() {
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: `R-${randomUUID()}`,
        name: "가명대상자",
        birthDate: "1940-01-01",
        gender: "F",
        addressRegion: "테스트동",
        addressDetailEnc: "test-only",
        agencyId: agency!.id,
        careGroup: "GENERAL",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: "test-only",
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .returning();
    const first = await createUser(agency!.id, "CARE_WORKER");
    const second = await createUser(agency!.id, "CARE_WORKER");
    const guardian = await createUser(null, "GUARDIAN");
    await db.insert(recipientAssignments).values([
      { recipientId: recipient!.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient!.id, userId: second.id, alertPriority: 2 },
    ]);
    await db.insert(guardians).values({ recipientId: recipient!.id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
    const device = async (label: string, fcmToken: string | null = null): Promise<TestDevice> => {
      const tokenId = randomUUID();
      const [row] = await db
        .insert(devices)
        .values({ recipientId: recipient!.id, location: "BEDROOM", label, status: "ACTIVE", tokenId, appVersion: "1.0.0", fcmToken })
        .returning();
      return { id: row!.id, token: signDeviceToken({ deviceId: row!.id, tokenId }, SECRET), tokenId, fcmToken };
    };
    return {
      recipientId: recipient!.id,
      first: first.id,
      second: second.id,
      guardian: guardian.id,
      bedroom: await device("안방"),
      living: await device("거실"),
      kitchen: await device("부엌", `fcm-${randomUUID()}`),
    };
  }
  type World = Awaited<ReturnType<typeof world>>;

  const userToken = (userId: string, role: Role, ttlMs = 15 * 60_000) =>
    signUserToken({ userId, role, expiresAt: new Date(scheduler.now() + ttlMs) }, SECRET);

  const connectUser = async (server: { port: number }, userId: string, role: Role) =>
    (await Client.open(server.port)).authenticate(userToken(userId, role));
  const connectDevice = async (server: { port: number }, device: TestDevice) => (await Client.open(server.port)).authenticate(device.token);

  const fall = config.fall;
  function fallEvent() {
    const sentAt = Date.now();
    const confirmedAt = sentAt - 2000;
    const occurredAt = confirmedAt - fall.still_after_lying_sec * 1000;
    const fps = 15;
    const lm = Array.from({ length: 33 }, () => [0.5, 0.5, 0.9]);
    const count = fps * (fall.clip_before_sec + fall.clip_after_sec);
    return {
      eventId: randomUUID(),
      type: "FALL_DETECTED",
      occurredAt: new Date(occurredAt).toISOString(),
      sentAt: new Date(sentAt).toISOString(),
      configVersion: "v-current",
      payload: {
        confirmedAt: new Date(confirmedAt).toISOString(),
        score: fall.weight_hip_drop + fall.weight_torso_change + fall.weight_box_flip + fall.weight_still,
        features: {
          hipDropSpeed: (fall.hip_drop_ratio / fall.hip_drop_window_sec) * 2,
          torsoAngleChangeDeg: fall.torso_change_deg + 10,
          torsoAngleChangeSec: fall.torso_change_window_sec / 2,
          boxRatioFlipped: true,
          stillSec: fall.still_after_lying_sec + 1,
        },
        clip: {
          fps,
          startAt: new Date(occurredAt - (fall.clip_before_sec + fall.clip_after_sec) * 1000).toISOString(),
          frames: Array.from({ length: count }, (_, i) => ({ t: Math.round((i * 1000) / fps), posture: i === count - 1 ? "LYING" : "STANDING", lm })),
        },
      },
    };
  }
  const postFall = (server: { app: FastifyInstance }, device: TestDevice, body: object = fallEvent()) =>
    server.app.inject({ method: "POST", url: `/api/v1/devices/${device.id}/events`, headers: { authorization: `Bearer ${device.token}` }, payload: body });

  const hipLandmarks = (x: number, y: number) => POSE_LANDMARKS.map((name) => (name.endsWith("_HIP") ? [x, y, 0.9] : [0.5, 0.5, 0.9]));
  const frame = (incidentId: string, deviceId: string, extra: Record<string, unknown> = {}) => ({
    incidentId,
    deviceId,
    posture: "LYING",
    lm: hipLandmarks(0.5, 0.5),
    recheckRequestId: null,
    seq: 0,
    ...extra,
  });
  const incidentOf = async (id: string) => (await db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const eventsOf = (incidentId: string, kind: "MODE_STARTED" | "MODE_STOPPED" | "RECHECK_DATA_REJECTED") =>
    db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, kind)));
  const securityLines = (deviceId: string) =>
    db.select().from(auditLogs).where(and(eq(auditLogs.action, "DEVICE_RECHECK_REJECTED"), eq(auditLogs.targetId, deviceId))).orderBy(desc(auditLogs.occurredAt));
  const redis = hub.client();

  /** 사건 하나를 만들고(카메라 안방이 감지) 시작 지시가 가도록 합니다. */
  async function startIncident(w: World): Promise<string> {
    const res = await postFall(serverA(), w.bedroom);
    expect(res.statusCode).toBe(201);
    return res.json().data.incidentId as string;
  }

  // ── 완료 조건 1: 시작 지시와 FCM CHECK_STATE ───────────────────────────

  describe("사건 모드 시작", () => {
    it("사건이 생기면 같은 대상자의 다른 카메라에 INCIDENT_MODE_START가 가고, 끊긴 카메라에는 FCM CHECK_STATE가 1번 나간다", async () => {
      const w = await world();
      const source = await connectDevice(serverA(), w.bedroom);
      const living = await connectDevice(serverB(), w.living); // 다른 서버에 붙은 카메라
      // 부엌 카메라는 연결하지 않음(끊겨 있음)

      const incidentId = await startIncident(w);

      const start = (await living.waitFor("INCIDENT_MODE_START"))[0]!;
      expect(start.payload).toEqual({ incidentId });
      await quiet();
      expect(source.of("INCIDENT_MODE_START")).toHaveLength(0); // 감지한 기기는 이벤트 응답으로 시작
      expect(living.of("INCIDENT_MODE_START")).toHaveLength(1);

      expect(push.sent).toEqual([{ token: w.kitchen.fcmToken, data: { command: "CHECK_STATE" } }]);
      const events = await eventsOf(incidentId, "MODE_STARTED");
      expect(events).toHaveLength(1);
      expect(events[0]!.detail).toEqual({ deviceCount: 2, connectedCount: 1, pushCount: 1 });
    });

    it("같은 이벤트를 다시 보내(200) 응답을 되풀이해도 지시와 FCM을 다시 보내지 않는다", async () => {
      const w = await world();
      const living = await connectDevice(serverA(), w.living);
      const body = fallEvent();
      const first = await postFall(serverA(), w.bedroom, body);
      const replay = await postFall(serverA(), w.bedroom, body);
      expect(first.statusCode).toBe(201);
      expect(replay.statusCode).toBe(200);
      await living.waitFor("INCIDENT_MODE_START");
      await quiet();
      expect(living.of("INCIDENT_MODE_START")).toHaveLength(1);
      expect(push.sent).toHaveLength(1);
      expect(await eventsOf(first.json().data.incidentId, "MODE_STARTED")).toHaveLength(1);
    });

    it("끊긴 기기에 FCM 토큰이 없거나 발송이 실패해도 사건 생성은 201이다", async () => {
      push.setMode({ kind: "always-fail" });
      const w = await world();
      const res = await postFall(serverA(), w.bedroom);
      expect(res.statusCode).toBe(201);
      await eventually(() => push.attemptCount === 1, "부엌 카메라만 토큰이 있음");
    });

    it("Redis가 응답하지 않아도 서버가 열리고, 낙상 이벤트는 실시간 알림을 기다리지 않고 201이다", async () => {
      const w = await world();
      const never = () => new Promise<never>(() => undefined);
      const hanging: RedisLike = {
        get: never,
        set: never,
        del: never,
        hset: never,
        hget: never,
        hdel: never,
        hincrby: never,
        hsetIfGreater: never,
        hgetall: never,
        expire: never,
        publish: never,
        subscribe: never,
        close: async () => undefined,
        time: never,
      };
      const rt = createRealtime({
        db,
        redis: hanging,
        config,
        logger,
        push,
        scheduler,
        verifyUserToken: createUserTokenVerifier(SECRET),
        verifyDeviceToken: createDeviceTokenVerifier(SECRET),
        sendOpsAlert: sendRealtimeOpsAlert,
      });
      const verifyDeviceToken = createDeviceTokenVerifier(SECRET);
      const outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger });
      // 구독이나 알림을 기다리면 여기서 멈춰 시험 시간이 넘습니다.
      const app = await buildApp({
        logger,
        checkDatabase: async () => undefined,
        realtime: { gateway: rt.gateway, deviceState: { db, verifyDeviceToken, modes: rt.modes, rechecks: rt.rechecks } },
        deviceEvents: {
          db,
          outbox,
          config,
          resolveFallConfig: (version) => (version === "v-current" ? config.fall : null),
          verifyDeviceToken,
          sendOpsAlert: async () => ({ status: "SENT", attempts: 1 }),
          logger,
          realtime: rt.hooks,
        },
      });
      try {
        const res = await postFall({ app }, w.bedroom);
        expect(res.statusCode).toBe(201);
      } finally {
        await app.close();
      }
    });

    it("다시 연결해 AUTH를 마친 기기에 현재 상태(사건 모드)를 다시 보낸다", async () => {
      useDefaultConditions = true;
      const w = await world();
      const incidentId = await startIncident(w);
      const kitchen = await connectDevice(serverB(), w.kitchen);
      expect((await kitchen.waitFor("INCIDENT_MODE_START"))[0]!.payload).toEqual({ incidentId });
      kitchen.close();
      await kitchen.waitClosed();
      await eventually(async () => !(await isDeviceConnected(redis, w.kitchen.id)), "연결 표시가 지워짐");

      const again = await connectDevice(serverA(), w.kitchen);
      expect((await again.waitFor("INCIDENT_MODE_START"))[0]!.payload).toEqual({ incidentId });

      // 사건이 끝나 유지 조건이 없으면 다시 연결해도 사건 모드를 보내지 않는다
      await db.update(incidents).set({ status: "DISMISSED", closedAt: new Date() }).where(eq(incidents.id, incidentId));
      const last = await connectDevice(serverA(), w.living);
      await quiet();
      expect(last.types()).toEqual(["AUTH_RESULT"]);
    });
  });

  // ── INCIDENT_UPDATED (완료 조건 6) ─────────────────────────────────────

  describe("INCIDENT_UPDATED", () => {
    it("API 서버 2대: 한 서버에서 사건을 만들면 다른 서버에 붙은 권한 있는 연결에만 가고, 권한 없는 연결에는 가지 않는다", async () => {
      const w = await world();
      const other = await world(); // 다른 대상자의 담당자·보호자
      const admin = await createUser(null, "ADMIN");
      const firstOnB = await connectUser(serverB(), w.first, "CARE_WORKER");
      const guardianOnB = await connectUser(serverB(), w.guardian, "GUARDIAN");
      const adminOnA = await connectUser(serverA(), admin.id, "ADMIN");
      const strangerOnB = await connectUser(serverB(), other.first, "CARE_WORKER");
      const strangerGuardian = await connectUser(serverB(), other.guardian, "GUARDIAN");
      const noAuth = await Client.open(serverB().port);

      const res = await postFall(serverA(), w.bedroom);
      const incidentId = res.json().data.incidentId as string;

      for (const client of [firstOnB, guardianOnB, adminOnA]) {
        const [update] = await client.waitFor("INCIDENT_UPDATED");
        expect(update!.payload).toEqual({ incidentId, status: "NOTIFYING_1ST", step: 1, isNew: true, updatedAt: expect.any(String) });
        expect(update!.traceId).toBe(res.json().meta.traceId);
        // 커밋된 뒤에 보냅니다: 받은 시점에 사건이 이미 저장되어 있습니다.
        expect((await incidentOf(incidentId)).status).toBe("NOTIFYING_1ST");
      }
      await quiet();
      expect(strangerOnB.of("INCIDENT_UPDATED")).toHaveLength(0);
      expect(strangerGuardian.of("INCIDENT_UPDATED")).toHaveLength(0);
      expect(noAuth.of("INCIDENT_UPDATED")).toHaveLength(0);
    });

    it("같은 사건에 다른 카메라의 감지가 병합되면(상태 변화 없음) 새 알림도 사건 모드 시작도 다시 보내지 않는다", async () => {
      const w = await world();
      const worker = await connectUser(serverA(), w.first, "CARE_WORKER");
      const kitchen = await connectDevice(serverA(), w.kitchen);
      const incidentId = await startIncident(w);
      await worker.waitFor("INCIDENT_UPDATED");
      await kitchen.waitFor("INCIDENT_MODE_START");
      const merged = await postFall(serverB(), w.living);
      expect(merged.json().data).toMatchObject({ incidentId, merged: true });
      await quiet();
      expect(worker.of("INCIDENT_UPDATED")).toHaveLength(1);
      expect(kitchen.of("INCIDENT_MODE_START")).toHaveLength(1);
      expect(await eventsOf(incidentId, "MODE_STARTED")).toHaveLength(1);
    });

    it("보호자 연결이 끊긴(unlinked) 보호자와 접근 토큰이 만료된 연결에는 가지 않는다", async () => {
      const w = await world();
      const worker = (await Client.open(serverA().port)).authenticate(userToken(w.first, "CARE_WORKER", 60_000));
      await db.update(guardians).set({ unlinkedAt: new Date() }).where(eq(guardians.userId, w.guardian));
      const unlinked = await connectUser(serverA(), w.guardian, "GUARDIAN");
      await (await worker).waitFor("AUTH_RESULT");
      await advanceStepwise(61_000); // 접근 토큰 만료 직후(다시 AUTH 전, 60초 안)
      await postFall(serverA(), w.bedroom);
      await quiet();
      const workerClient = await worker;
      expect(workerClient.of("INCIDENT_UPDATED")).toHaveLength(0);
      expect(unlinked.of("INCIDENT_UPDATED")).toHaveLength(0);
      // 새 토큰으로 다시 AUTH하면 이어서 받는다
      workerClient.send("AUTH", { token: userToken(w.first, "CARE_WORKER") });
      await workerClient.waitFor("AUTH_RESULT", 2);
      const second = await world();
      await db.update(recipientAssignments).set({ userId: w.first }).where(eq(recipientAssignments.userId, second.first));
      await postFall(serverA(), second.bedroom);
      await workerClient.waitFor("INCIDENT_UPDATED");
    });

    it("뒤 이슈(#102·#103·#108)가 부르는 사건 갱신 알림 함수로 상태 변경도 같은 경로로 간다", async () => {
      const w = await world();
      const worker = await connectUser(serverB(), w.first, "CARE_WORKER");
      const incidentId = randomUUID();
      await serverA().rt.incidentUpdated({
        incidentId,
        recipientId: w.recipientId,
        status: "NOTIFYING_2ND",
        step: 2,
        isNew: false,
        updatedAt: new Date("2026-12-08T00:00:30Z"),
        traceId: "trace-2nd",
      });
      const [update] = await worker.waitFor("INCIDENT_UPDATED");
      expect(update).toMatchObject({ traceId: "trace-2nd", payload: { incidentId, status: "NOTIFYING_2ND", step: 2, isNew: false, updatedAt: "2026-12-08T00:00:30.000Z" } });
    });
  });

  // ── 완료 조건 4: 연결 규칙(실제 소켓) ──────────────────────────────────

  describe("연결 규칙", () => {
    it("토큰이 주소에 들어 있으면 연결을 받지 않는다", async () => {
      const client = await Client.open(serverA().port, "/api/v1/realtime?token=abc");
      expect((await client.waitClosed()).code).toBe(CLOSE.BAD_REQUEST);
    });

    it("5초 안에 AUTH가 없으면 끊고, 5초 안에 오면 이어 간다", async () => {
      const silent = await Client.open(serverA().port);
      const quick = await Client.open(serverA().port);
      scheduler.advance(AUTH_TIMEOUT_SEC * 1000 - 1);
      await quick.authenticate(userToken(randomUUID(), "ADMIN"));
      scheduler.advance(1);
      expect(await silent.waitClosed()).toEqual({ code: CLOSE.AUTH_FAILED, reason: "AUTH_TIMEOUT" });
      expect(quick.closed).toBeNull();
    });

    it("다른 기기의 토큰·폐기된 토큰·키가 다른 토큰은 AUTH_RESULT 실패로 끊는다", async () => {
      const w = await world();
      await db.update(devices).set({ status: "REVOKED", revokedAt: new Date() }).where(eq(devices.id, w.living.id));
      const revoked = await Client.open(serverA().port);
      revoked.send("AUTH", { token: w.living.token });
      expect((await revoked.waitFor("AUTH_RESULT"))[0]!.payload).toEqual({ isOk: false, reason: "DEVICE_TOKEN_REVOKED" });
      expect((await revoked.waitClosed()).code).toBe(CLOSE.AUTH_FAILED);

      const wrongKey = await Client.open(serverA().port);
      wrongKey.send("AUTH", { token: signDeviceToken({ deviceId: w.bedroom.id, tokenId: w.bedroom.tokenId }, "other-secret") });
      expect((await wrongKey.waitFor("AUTH_RESULT"))[0]!.payload).toMatchObject({ isOk: false, reason: "AUTH_TOKEN_INVALID" });
    });
  });

  // ── 완료 조건 2: Redis에 카메라별 최신 프레임 ──────────────────────────

  describe("SKELETON_FRAME 받기", () => {
    it("받은 좌표를 카메라별로 Redis에 두고 10분 뒤 사라진다. DB에는 쌓지 않는다", async () => {
      const w = await world();
      const incidentId = await startIncident(w);
      const bedroom = await connectDevice(serverA(), w.bedroom);
      const living = await connectDevice(serverB(), w.living);
      bedroom.send("SKELETON_FRAME", frame(incidentId, w.bedroom.id, { posture: "LYING" }));
      living.send("SKELETON_FRAME", frame(incidentId, w.living.id, { posture: "SITTING", seq: 1 }));

      const a = await eventually(() => readLatestFrame(redis, w.bedroom.id), "안방 프레임");
      const b = await eventually(() => readLatestFrame(redis, w.living.id), "거실 프레임");
      expect(a).toMatchObject({ incidentId, deviceId: w.bedroom.id, posture: "LYING", seq: 0 });
      expect(b).toMatchObject({ deviceId: w.living.id, posture: "SITTING", seq: 1 });
      expect(hub.ttlSec(latestFrameKey(w.bedroom.id))).toBe(SKELETON_TTL_SEC);

      // 사건별 판정 자료: 마지막 프레임 시각, 최근 30초 이동량, 회복 여부
      const judgment = await readIncidentJudgment(redis, incidentId, scheduler.now());
      expect(judgment.lastFrameAt?.getTime()).toBe(scheduler.now());
      expect(judgment).toMatchObject({ movement30s: 0, isRecovered: false, recheckRequestId: null, isUndeterminable: false });

      scheduler.advance(SKELETON_TTL_SEC * 1000);
      expect(await readLatestFrame(redis, w.bedroom.id)).toBeNull();
      expect(await readLatestFrame(redis, w.living.id)).toBeNull();
      expect(hub.has(judgmentKey(incidentId))).toBe(false);
    });

    it("다른 대상자의 사건이나 다른 기기 번호가 실린 좌표는 버린다", async () => {
      const w = await world();
      const other = await world();
      const otherIncident = await startIncident(other);
      const incidentId = await startIncident(w);
      const bedroom = await connectDevice(serverA(), w.bedroom);
      bedroom.send("SKELETON_FRAME", frame(otherIncident, w.bedroom.id)); // 연결되지 않은 대상자의 사건
      bedroom.send("SKELETON_FRAME", frame(incidentId, w.living.id)); // 다른 기기 번호
      bedroom.send("SKELETON_FRAME", frame(randomUUID(), w.bedroom.id)); // 없는 사건
      await quiet();
      expect(await readLatestFrame(redis, w.bedroom.id)).toBeNull();
      expect(hub.has(judgmentKey(otherIncident))).toBe(false);
      expect(bedroom.closed).toBeNull();
    });
  });

  // ── 완료 조건 5: 재확인 좌표 검사 ──────────────────────────────────────

  describe("재확인 좌표 검사 (보안 확인 전)", () => {
    async function recheckSetup() {
      const w = await world();
      const incidentId = await startIncident(w);
      const bedroom = await connectDevice(serverA(), w.bedroom);
      const living = await connectDevice(serverB(), w.living);
      const requestId = (await serverA().rt.rechecks.issueRecheckRequest({
        incidentId,
        recipientId: w.recipientId,
        traceId: "trace-recheck",
      }))!;
      await bedroom.waitFor("RECHECK_REQUEST");
      await living.waitFor("RECHECK_REQUEST");
      return { w, incidentId, bedroom, living, requestId };
    }
    it("요청 번호를 발급해 모든 카메라에 RECHECK_REQUEST를 보내고, 사건에 번호를 저장한다", async () => {
      const { w, incidentId, bedroom, living, requestId } = await recheckSetup();
      for (const client of [bedroom, living]) {
        expect(client.of("RECHECK_REQUEST")[0]!.payload).toEqual({ incidentId, recheckRequestId: requestId });
      }
      expect(await incidentOf(incidentId)).toMatchObject({ recheckRequestId: requestId, recheckLastSeq: null });
      expect(await readIncidentJudgment(redis, incidentId, scheduler.now())).toMatchObject({ recheckRequestId: requestId, isUndeterminable: true });
      // 사건이 끝난 뒤에는 요청을 내지 않는다
      await db.update(incidents).set({ status: "DISMISSED", closedAt: new Date() }).where(eq(incidents.id, incidentId));
      expect(await serverA().rt.rechecks.issueRecheckRequest({ incidentId, recipientId: w.recipientId, traceId: "t" })).toBeNull();
    });

    it("검사를 통과한 좌표(요청 번호 일치, 순번 증가, 10초 안)만 판정에 쓰고 순번을 올린다", async () => {
      const { w, incidentId, bedroom, requestId } = await recheckSetup();
      bedroom.send("SKELETON_FRAME", frame(incidentId, w.bedroom.id, { recheckRequestId: requestId, seq: 1, posture: "LYING" }));
      await eventually(async () => (await incidentOf(incidentId)).recheckLastSeq === 1, "순번 1");
      bedroom.send("SKELETON_FRAME", frame(incidentId, w.bedroom.id, { recheckRequestId: requestId, seq: 2, posture: "LYING" }));
      await eventually(async () => (await incidentOf(incidentId)).recheckLastSeq === 2, "순번 2");
      expect(await readIncidentJudgment(redis, incidentId, scheduler.now())).toMatchObject({ isUndeterminable: false, recheckRequestId: requestId });
      expect((await readLatestFrame(redis, w.bedroom.id))?.recheckRequestId).toBe(requestId);
      await quiet();
      expect(bedroom.of("RECHECK_REQUEST")).toHaveLength(1); // 새 요청 없음
      expect(await eventsOf(incidentId, "RECHECK_DATA_REJECTED")).toHaveLength(0);
    });

    const rejectCases: Array<{ name: string; reason: string; prepare?: (c: Awaited<ReturnType<typeof recheckSetup>>) => Promise<void>; make: (id: string, c: Awaited<ReturnType<typeof recheckSetup>>) => { extra: Record<string, unknown>; ts?: number } }> = [
      { name: "요청 번호가 틀린 좌표", reason: "REQUEST_ID_MISMATCH", make: () => ({ extra: { recheckRequestId: randomUUID(), seq: 1 } }) },
      {
        name: "순번이 이미 받은 것보다 줄어든 좌표",
        reason: "SEQ_NOT_INCREASING",
        prepare: async (c) => {
          c.bedroom.send("SKELETON_FRAME", frame(c.incidentId, c.w.bedroom.id, { recheckRequestId: c.requestId, seq: 5 }));
          await eventually(async () => (await incidentOf(c.incidentId)).recheckLastSeq === 5, "순번 5");
        },
        make: (id) => ({ extra: { recheckRequestId: id, seq: 3 } }),
      },
      {
        name: "순번이 같은 좌표(다시 보내기)",
        reason: "SEQ_NOT_INCREASING",
        prepare: async (c) => {
          c.bedroom.send("SKELETON_FRAME", frame(c.incidentId, c.w.bedroom.id, { recheckRequestId: c.requestId, seq: 5 }));
          await eventually(async () => (await incidentOf(c.incidentId)).recheckLastSeq === 5, "순번 5");
        },
        make: (id) => ({ extra: { recheckRequestId: id, seq: 5 } }),
      },
      { name: "받은 시각이 10초를 넘은 좌표", reason: "STALE_FRAME", make: (id) => ({ extra: { recheckRequestId: id, seq: 1 }, ts: -(STALE_MS + 1000) }) },
      { name: "미래 시각이 실린 좌표", reason: "STALE_FRAME", make: (id) => ({ extra: { recheckRequestId: id, seq: 1 }, ts: STALE_MS + 1000 }) },
    ];

    for (const testCase of rejectCases) {
      it(`${testCase.name}는 판정에 쓰지 않고 판정 불가로 두며 새 좌표 요청을 보낸다`, async () => {
        const c = await recheckSetup();
        await testCase.prepare?.(c);
        const before = (await readIncidentJudgment(redis, c.incidentId, scheduler.now())).lastFrameAt;
        const { extra, ts } = testCase.make(c.requestId, c);
        c.bedroom.send("SKELETON_FRAME", frame(c.incidentId, c.w.bedroom.id, { posture: "SITTING", ...extra }), ts ?? 0);
        // 새 좌표 요청이 두 카메라에 모두 가고, 번호가 바뀐다
        const second = (await c.bedroom.waitFor("RECHECK_REQUEST", 2))[1]!;
        await c.living.waitFor("RECHECK_REQUEST", 2);
        const newId = second.payload.recheckRequestId as string;
        expect(newId).not.toBe(c.requestId);
        expect(await incidentOf(c.incidentId)).toMatchObject({ recheckRequestId: newId, recheckLastSeq: null });
        // 판정에 쓰이지 않았다: 마지막 프레임 시각이 바뀌지 않고, 회복으로 보이지 않으며, 새 번호의 좌표가 올 때까지 판정 불가
        const judgment = await readIncidentJudgment(redis, c.incidentId, scheduler.now());
        expect(judgment).toMatchObject({ recheckRequestId: newId, isUndeterminable: true, isRecovered: false });
        expect(judgment.lastFrameAt?.getTime() ?? null).toBe(before?.getTime() ?? null);
        const rejected = await eventsOf(c.incidentId, "RECHECK_DATA_REJECTED");
        expect(rejected).toHaveLength(1);
        expect(rejected[0]!.detail).toEqual({ reason: testCase.reason, deviceId: c.w.bedroom.id });
      });
    }

    it("새 요청이 나간 직후 오는 바로 앞 번호의 좌표는 거부하되 요청을 또 내지 않는다", async () => {
      const c = await recheckSetup();
      c.bedroom.send("SKELETON_FRAME", frame(c.incidentId, c.w.bedroom.id, { recheckRequestId: randomUUID(), seq: 1 }));
      const newId = ((await c.bedroom.waitFor("RECHECK_REQUEST", 2))[1]!.payload.recheckRequestId as string);
      // 앞 번호(처음 요청)를 단 좌표가 아직 오가는 중
      c.bedroom.send("SKELETON_FRAME", frame(c.incidentId, c.w.bedroom.id, { recheckRequestId: c.requestId, seq: 2 }));
      await quiet();
      expect(c.bedroom.of("RECHECK_REQUEST")).toHaveLength(2);
      expect((await incidentOf(c.incidentId)).recheckRequestId).toBe(newId);
      expect((await readIncidentJudgment(redis, c.incidentId, scheduler.now())).isUndeterminable).toBe(true);
    });

    it("요청 번호가 없는 좌표(기기가 요청을 받기 전)는 쓰지 않지만 새 요청도 내지 않는다", async () => {
      const c = await recheckSetup();
      c.bedroom.send("SKELETON_FRAME", frame(c.incidentId, c.w.bedroom.id, { recheckRequestId: null }));
      await quiet();
      expect(c.bedroom.of("RECHECK_REQUEST")).toHaveLength(1);
      expect((await incidentOf(c.incidentId)).recheckRequestId).toBe(c.requestId);
      expect(await readLatestFrame(redis, c.w.bedroom.id)).toBeNull();
    });

    it("같은 번호를 두고 거부가 동시에 여러 번 나도 새 요청은 하나만 나간다", async () => {
      const c = await recheckSetup();
      const bad = (seq: number) => ({
        type: "SKELETON_FRAME" as const,
        ts: new Date(scheduler.now() - STALE_MS - 1000).toISOString(),
        traceId: "t",
        payload: frame(c.incidentId, c.w.bedroom.id, { recheckRequestId: c.requestId, seq }) as never,
      });
      const device = { id: c.w.bedroom.id, recipientId: c.w.recipientId, tokenId: c.w.bedroom.tokenId };
      const outcomes = await Promise.all([1, 2, 3, 4].map((seq) => serverA().rt.rechecks.handleFrame(device, bad(seq))));
      expect(outcomes.filter((o) => o.kind === "REJECTED" && o.reissuedRequestId !== null)).toHaveLength(1);
      expect(await eventsOf(c.incidentId, "RECHECK_DATA_REJECTED")).toHaveLength(1);
    });

    it("검사를 통과하기 전의 좌표로는 회복으로 판정하지 않는다. 통과한 좌표가 recovery_hold_sec 이어져야 회복이다", async () => {
      const c = await recheckSetup();
      // 앉은 자세를 오래 보내지만 요청 번호가 틀려 모두 거부됨.
      // 첫 거부는 새 요청 번호를 냅니다. 아래에서 "마지막으로 낸 요청 번호"를 읽기 전에 세 좌표의 거부가 모두 처리돼야 하므로,
      // 시간(60ms)에 기대지 않고 거부 횟수가 올라간 것을 기다립니다. 한 연결의 메시지는 차례로 처리되므로 3번째가 세어졌으면 앞의 새 요청은 끝났습니다(#718).
      const rejectionCount = async () => Number((await redis.hget(judgmentKey(c.incidentId), `reject:${c.w.bedroom.id}`)) ?? 0);
      for (let i = 0; i < 3; i += 1) {
        c.bedroom.send("SKELETON_FRAME", frame(c.incidentId, c.w.bedroom.id, { posture: "SITTING", recheckRequestId: randomUUID(), seq: i }));
        await eventually(async () => (await rejectionCount()) === i + 1, `거부 ${i + 1}건`);
        scheduler.advance(HOLD_MS);
      }
      let judgment = await readIncidentJudgment(redis, c.incidentId, scheduler.now());
      expect(judgment).toMatchObject({ isRecovered: false, isUndeterminable: true, lastFrameAt: null });

      // 마지막으로 낸 요청 번호로 통과한 좌표
      const current = (await incidentOf(c.incidentId)).recheckRequestId!;
      c.bedroom.send("SKELETON_FRAME", frame(c.incidentId, c.w.bedroom.id, { posture: "SITTING", recheckRequestId: current, seq: 1 }));
      await eventually(async () => (await incidentOf(c.incidentId)).recheckLastSeq === 1, "순번 1");
      judgment = await readIncidentJudgment(redis, c.incidentId, scheduler.now());
      expect(judgment).toMatchObject({ isRecovered: false, isUndeterminable: false });
      scheduler.advance(HOLD_MS);
      c.bedroom.send("SKELETON_FRAME", frame(c.incidentId, c.w.bedroom.id, { posture: "SITTING", recheckRequestId: current, seq: 2 }));
      await eventually(async () => (await readIncidentJudgment(redis, c.incidentId, scheduler.now())).isRecovered, "회복");
    });

    it("같은 폰의 반복 거부는 보안 이벤트(감사 로그 한 줄: actor DEVICE, detail.securityEvent)로 남긴다. 첫 거부는 남기지 않는다", async () => {
      const c = await recheckSetup();
      const reject = (n: number) => c.bedroom.send("SKELETON_FRAME", frame(c.incidentId, c.w.bedroom.id, { recheckRequestId: randomUUID(), seq: n }));
      reject(1);
      await c.bedroom.waitFor("RECHECK_REQUEST", 2); // 첫 거부는 새 좌표를 요청
      expect(await securityLines(c.w.bedroom.id)).toHaveLength(0);
      for (let n = 2; n <= RECHECK_REPEAT_REJECTION_COUNT + 1; n += 1) {
        reject(n);
      }
      await eventually(async () => (await securityLines(c.w.bedroom.id)).length > 0, "보안 이벤트");
      await quiet();
      // 반복 거부로는 새 요청을 다시 내지 않으므로 요청 번호가 그대로이고, 같은 요청 번호 동안의 보안 이벤트는 한 줄입니다.
      expect(c.bedroom.of("RECHECK_REQUEST")).toHaveLength(2);
      const lines = await securityLines(c.w.bedroom.id);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ actorType: "DEVICE", actorId: c.w.bedroom.id, targetType: "DEVICE", result: "FAILURE" });
      expect(lines[0]!.detail).toMatchObject({ securityEvent: true, incidentId: c.incidentId, reason: "REQUEST_ID_MISMATCH" });
      // 다른 카메라의 거부는 따로 센다
      expect(await securityLines(c.w.living.id)).toHaveLength(0);
    });

    it("카메라마다 순번을 따로 늘려도 모두 판정에 쓰고, 같은 카메라의 순번이 줄면 거부한다", async () => {
      const c = await recheckSetup();
      const send = (client: typeof c.bedroom, deviceId: string, seq: number) =>
        client.send("SKELETON_FRAME", frame(c.incidentId, deviceId, { recheckRequestId: c.requestId, seq, posture: "SITTING" }));
      for (let seq = 1; seq <= 3; seq += 1) {
        send(c.bedroom, c.w.bedroom.id, seq);
        await eventually(async () => (await readLatestFrame(redis, c.w.bedroom.id))?.seq === seq, `안방 순번 ${seq}`);
        send(c.living, c.w.living.id, seq);
        await eventually(async () => (await readLatestFrame(redis, c.w.living.id))?.seq === seq, `거실 순번 ${seq}`);
      }
      await quiet();
      expect(c.living.of("RECHECK_REQUEST")).toHaveLength(1); // 새 요청 없음
      expect((await incidentOf(c.incidentId)).recheckRequestId).toBe(c.requestId);
      expect(await eventsOf(c.incidentId, "RECHECK_DATA_REJECTED")).toHaveLength(0);
      expect(await securityLines(c.w.living.id)).toHaveLength(0);
      expect(await securityLines(c.w.bedroom.id)).toHaveLength(0);

      // 거실 카메라가 자기 순번보다 작은 값을 다시 보내면 거부(안방 순번과는 상관없음)
      send(c.living, c.w.living.id, 2);
      await c.living.waitFor("RECHECK_REQUEST", 2);
      const rejected = await eventsOf(c.incidentId, "RECHECK_DATA_REJECTED");
      expect(rejected.map((e) => e.detail)).toEqual([{ reason: "SEQ_NOT_INCREASING", deviceId: c.w.living.id }]);
    });

    it("시계가 틀린 카메라 하나가 거부를 되풀이해도 새 요청은 한 번만 나가고, 정상 카메라의 좌표로 회복을 판정한다", async () => {
      const c = await recheckSetup();
      const latestId = () => c.living.of("RECHECK_REQUEST").at(-1)!.payload.recheckRequestId as string;
      // 안방 카메라: 시계가 받은 시각 검사 기준보다 앞서 있어 모든 좌표가 거부됨
      const stale = (seq: number) =>
        c.bedroom.send("SKELETON_FRAME", frame(c.incidentId, c.w.bedroom.id, { recheckRequestId: latestId(), seq }), STALE_MS + 1000);
      stale(1);
      await c.living.waitFor("RECHECK_REQUEST", 2);
      const newId = latestId();
      for (let seq = 2; seq <= RECHECK_REPEAT_REJECTION_COUNT + 2; seq += 1) {
        stale(seq);
      }
      // 거실 카메라: 새 번호로 앉음을 recovery_hold_sec 동안 보냄
      c.living.send("SKELETON_FRAME", frame(c.incidentId, c.w.living.id, { posture: "SITTING", recheckRequestId: newId, seq: 1 }));
      await eventually(async () => (await incidentOf(c.incidentId)).recheckLastSeq === 1, "거실 순번 1");
      scheduler.advance(HOLD_MS);
      c.living.send("SKELETON_FRAME", frame(c.incidentId, c.w.living.id, { posture: "SITTING", recheckRequestId: newId, seq: 2 }));
      await eventually(async () => (await readIncidentJudgment(redis, c.incidentId, scheduler.now())).isRecovered, "회복");
      await eventually(async () => (await securityLines(c.w.bedroom.id)).length > 0, "안방 보안 이벤트");
      await quiet();
      expect(c.living.of("RECHECK_REQUEST")).toHaveLength(2);
      expect((await incidentOf(c.incidentId)).recheckRequestId).toBe(newId);
      expect(await readIncidentJudgment(redis, c.incidentId, scheduler.now())).toMatchObject({ recheckRequestId: newId, isUndeterminable: false });
      expect(await eventsOf(c.incidentId, "RECHECK_DATA_REJECTED")).toHaveLength(1);
      expect(await securityLines(c.w.bedroom.id)).toHaveLength(1);
    });

    describe("첫 거부부터 남기는 사유와 버전 칸 (#406, 보안 확인 12/9 #308 S7 덧붙임·S6 나)", () => {
      const rejectedFrame = (c: Awaited<ReturnType<typeof recheckSetup>>, seq: number, tsOffsetMs = 0) => ({
        type: "SKELETON_FRAME" as const,
        ts: new Date(scheduler.now() + tsOffsetMs).toISOString(),
        traceId: "trace-406",
        payload: frame(c.incidentId, c.w.bedroom.id, { recheckRequestId: c.requestId, seq }) as never,
      });

      it("토큰 오류(TOKEN_INVALID)는 첫 거부부터 보안 이벤트가 남고 detail에 앱 버전·설정 버전이 있다", async () => {
        const c = await recheckSetup();
        // 연결 때의 토큰과 지금 기기 행의 토큰이 다름(재등록 등)
        const device = { id: c.w.bedroom.id, recipientId: c.w.recipientId, tokenId: randomUUID() };
        const outcome = await serverA().rt.rechecks.handleFrame(device, rejectedFrame(c, 1));
        expect(outcome).toMatchObject({ kind: "REJECTED", reason: "TOKEN_INVALID", reissuedRequestId: null });
        const lines = await securityLines(c.w.bedroom.id);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({ actorType: "DEVICE", actorId: c.w.bedroom.id, result: "FAILURE" });
        expect(lines[0]!.detail).toEqual({
          securityEvent: true,
          incidentId: c.incidentId,
          reason: "TOKEN_INVALID",
          rejectionCount: 1,
          appVersion: "1.0.0",
          configVersion: "v-current",
        });
      });

      it("연결되지 않은 기기(NOT_LINKED_DEVICE)는 첫 거부부터 보안 이벤트가 남는다", async () => {
        const c = await recheckSetup();
        const other = await world();
        // 다른 대상자로 옮긴 기기(연결은 아직 옛 대상자로 남아 있음)
        await db.update(devices).set({ recipientId: other.recipientId }).where(eq(devices.id, c.w.bedroom.id));
        const device = { id: c.w.bedroom.id, recipientId: c.w.recipientId, tokenId: c.w.bedroom.tokenId };
        const outcome = await serverA().rt.rechecks.handleFrame(device, rejectedFrame(c, 1));
        expect(outcome).toMatchObject({ kind: "REJECTED", reason: "NOT_LINKED_DEVICE", reissuedRequestId: null });
        const lines = await securityLines(c.w.bedroom.id);
        expect(lines).toHaveLength(1);
        expect(lines[0]!.detail).toMatchObject({ securityEvent: true, reason: "NOT_LINKED_DEVICE", rejectionCount: 1, appVersion: "1.0.0", configVersion: "v-current" });
      });

      it("받은 시각이 늦은 좌표(STALE_FRAME)는 지금처럼 첫 거부는 남기지 않고 두 번째부터 남긴다", async () => {
        const c = await recheckSetup();
        const device = { id: c.w.bedroom.id, recipientId: c.w.recipientId, tokenId: c.w.bedroom.tokenId };
        const first = await serverA().rt.rechecks.handleFrame(device, rejectedFrame(c, 1, -(STALE_MS + 1000)));
        expect(first).toMatchObject({ kind: "REJECTED", reason: "STALE_FRAME" });
        expect(await securityLines(c.w.bedroom.id)).toHaveLength(0);
        // 첫 거부로 새 요청이 나가 요청 번호가 바뀌었으므로 새 번호로 다시 늦은 좌표를 보냄
        const current = (await incidentOf(c.incidentId)).recheckRequestId!;
        const second = await serverA().rt.rechecks.handleFrame(device, {
          ...rejectedFrame(c, 2, -(STALE_MS + 1000)),
          payload: frame(c.incidentId, c.w.bedroom.id, { recheckRequestId: current, seq: 2 }) as never,
        });
        expect(second).toMatchObject({ kind: "REJECTED", reason: "STALE_FRAME" });
        const lines = await securityLines(c.w.bedroom.id);
        expect(lines).toHaveLength(1);
        expect(lines[0]!.detail).toMatchObject({ reason: "STALE_FRAME", rejectionCount: RECHECK_REPEAT_REJECTION_COUNT, appVersion: "1.0.0", configVersion: "v-current" });
      });

      it("재확인 거부의 보안 이벤트도 같은 기기의 몰림 건수에 들어가, 낙상 기록의 보안 이벤트와 합쳐 3건이면 운영 알림이 간다", async () => {
        const c = await recheckSetup();
        realtimeOpsAlerts.length = 0;
        // 같은 기기의 다른 보안 이벤트 2건(점수 불일치 낙상의 감사 로그와 같은 모양)을 먼저 둠
        for (let i = 0; i < 2; i += 1) {
          await db.insert(auditLogs).values({
            eventId: randomUUID(),
            actorType: "DEVICE",
            actorId: c.w.bedroom.id,
            action: "DEVICE_EVENT_MISMATCH",
            targetType: "DEVICE",
            targetId: c.w.bedroom.id,
            result: "FAILURE",
            detail: { securityEvent: true, eventId: randomUUID() },
            occurredAt: new Date(),
          });
        }
        expect(realtimeOpsAlerts).toEqual([]);
        const device = { id: c.w.bedroom.id, recipientId: c.w.recipientId, tokenId: randomUUID() };
        await serverA().rt.rechecks.handleFrame(device, rejectedFrame(c, 1));
        expect(realtimeOpsAlerts).toEqual([
          expect.objectContaining({ kind: "DEVICE_SECURITY_EVENT_BURST", subjectId: c.w.bedroom.id, reason: "SECURITY_EVENTS_3" }),
        ]);
      });
    });

    it("재확인 중 기기 토큰이 폐기되면 그 폰의 좌표는 쓰지 않는다", async () => {
      const c = await recheckSetup();
      await db.update(devices).set({ status: "REVOKED", revokedAt: new Date() }).where(eq(devices.id, c.w.bedroom.id));
      c.bedroom.send("SKELETON_FRAME", frame(c.incidentId, c.w.bedroom.id, { recheckRequestId: c.requestId, seq: 1 }));
      await quiet();
      expect((await incidentOf(c.incidentId)).recheckLastSeq).toBeNull();
      expect(await readLatestFrame(redis, c.w.bedroom.id)).toBeNull();
      expect((await incidentOf(c.incidentId)).recheckRequestId).toBe(c.requestId); // 폐기된 폰 때문에 새 요청을 내지 않음
    });
  });

  // ── 완료 조건 3: 유지 판정과 INCIDENT_MODE_STOP ────────────────────────

  describe("사건 모드 유지·중지", () => {
    async function closedFalseAlarm() {
      const w = await world();
      const bedroom = await connectDevice(serverA(), w.bedroom);
      const living = await connectDevice(serverB(), w.living);
      const incidentId = await startIncident(w);
      await living.waitFor("INCIDENT_MODE_START");
      // 화면만 보고 오탐으로 끝낸 사건(조치 기록은 #108이 만듭니다. 여기서는 상태만 바꿈)
      await db.update(incidents).set({ status: "DISMISSED", closedAt: new Date() }).where(eq(incidents.id, incidentId));
      return { w, incidentId, bedroom, living };
    }

    it("닫은 뒤 확인이 끝나면 INCIDENT_MODE_STOP이 모든 카메라에 한 번 가고, 남은 유지 조건이 있으면 가지 않는다", async () => {
      const { incidentId, bedroom, living } = await closedFalseAlarm();
      const stopIt = () => serverA().rt.modes.stopIncidentModeIfDone({ incidentId, traceId: "trace-stop" });

      conditions.CLOSE_CHECK = true; // 닫은 뒤 확인 30초가 아직 진행 중
      expect(await stopIt()).toMatchObject({ stopped: false, decision: { keep: true, reasons: ["CLOSE_CHECK"] } });
      conditions = { ...conditions, CLOSE_CHECK: false, RESPONSE: true }; // 대응 중 60분
      expect(await stopIt()).toMatchObject({ stopped: false, decision: { keep: true, reasons: ["RESPONSE"] } });
      conditions = { ...conditions, RESPONSE: false, DISPATCH_CHECK: true }; // 출동 확인
      expect(await stopIt()).toMatchObject({ stopped: false });
      await quiet();
      expect(bedroom.of("INCIDENT_MODE_STOP")).toHaveLength(0);
      expect(await eventsOf(incidentId, "MODE_STOPPED")).toHaveLength(0);

      conditions = { CHAIN: false, LIVE_VIEW: false, RESPONSE: false, DISPATCH_CHECK: false, CLOSE_CHECK: false };
      expect(await stopIt()).toMatchObject({ stopped: true, decision: { keep: false, reasons: [] } });
      for (const client of [bedroom, living]) {
        expect((await client.waitFor("INCIDENT_MODE_STOP"))[0]!.payload).toEqual({ incidentId });
      }
      expect(await eventsOf(incidentId, "MODE_STOPPED")).toHaveLength(1);

      // 다시 불러도 한 번만
      expect(await stopIt()).toMatchObject({ stopped: false });
      await quiet();
      expect(bedroom.of("INCIDENT_MODE_STOP")).toHaveLength(1);
      expect(await eventsOf(incidentId, "MODE_STOPPED")).toHaveLength(1);
    });

    it("같은 사건을 서버 2대가 동시에 중지하려 해도 STOP은 한 번이다", async () => {
      const { incidentId, bedroom } = await closedFalseAlarm();
      const results = await Promise.all(
        [serverA(), serverB(), serverA(), serverB(), serverA()].map((s) => s.rt.modes.stopIncidentModeIfDone({ incidentId, traceId: "t" })),
      );
      expect(results.filter((r) => r.stopped)).toHaveLength(1);
      await bedroom.waitFor("INCIDENT_MODE_STOP");
      await quiet();
      expect(bedroom.of("INCIDENT_MODE_STOP")).toHaveLength(1);
      expect(await eventsOf(incidentId, "MODE_STOPPED")).toHaveLength(1);
    });

    it("재확인으로 사건 모드를 다시 시작하면(START) 이력이 한 줄 더 남고, 그 뒤 중지는 다시 한 번 간다", async () => {
      const { w, incidentId, living } = await closedFalseAlarm();
      await serverA().rt.modes.stopIncidentModeIfDone({ incidentId, traceId: "t" });
      await living.waitFor("INCIDENT_MODE_STOP");
      await serverA().rt.modes.startIncidentMode({ incidentId, recipientId: w.recipientId, sourceDeviceId: null, traceId: "t" });
      await living.waitFor("INCIDENT_MODE_START", 2);
      expect(await eventsOf(incidentId, "MODE_STARTED")).toHaveLength(2);
      await serverA().rt.modes.stopIncidentModeIfDone({ incidentId, traceId: "t" });
      await living.waitFor("INCIDENT_MODE_STOP", 2);
      expect(await eventsOf(incidentId, "MODE_STOPPED")).toHaveLength(2);
    });

    it("끝난 사건·없는 사건에 중지를 불러도 아무 일이 없다", async () => {
      expect(await serverA().rt.modes.stopIncidentModeIfDone({ incidentId: randomUUID(), traceId: "t" })).toEqual({ stopped: false, decision: null });
    });
  });

  // ── 영상 송출 지시 STREAM_START (#185) ───────────────────────────────

  describe("영상 송출 지시 (#185)", () => {
    const getStream = async (device: TestDevice) => {
      const res = await serverA().app.inject({ method: "GET", url: `/api/v1/devices/${device.id}/state`, headers: { authorization: `Bearer ${device.token}` } });
      expect(res.statusCode).toBe(200);
      return res.json().data.stream as { roomName: string; url: string; token: string } | null;
    };
    const consent = (w: World) => db.update(recipients).set({ liveVideoConsentedAt: new Date() }).where(eq(recipients.id, w.recipientId));

    /** 송출 토큰: 그 방에 송출만, 시청·데이터 송신 불가, 참가자 이름은 기기마다 */
    function expectPublishOnly(instruction: { roomName: string; url: string; token: string } | null | undefined, incidentId: string, deviceId: string) {
      expect(instruction).toMatchObject({ roomName: `incident-${incidentId}`, url: LIVEKIT.publicUrl });
      const claims = decodeJwt(instruction!.token);
      expect(claims.sub).toBe(`publisher:${deviceId}`);
      expect(claims.video).toEqual({ room: `incident-${incidentId}`, roomJoin: true, canPublish: true, canSubscribe: false, canPublishData: false });
      expect(claims.exp - claims.nbf).toBeGreaterThan(0);
      expect(claims.exp - claims.nbf).toBeLessThanOrEqual(config.incident.live_link_ttl_min * 60);
    }

    it("동의한 대상자의 사건이 생기면 감지한 기기를 포함해 붙어 있는 모든 감지 기기에 기기별 송출 토큰으로 STREAM_START가 가고, 끊긴 기기는 상태 조회로 받는다", async () => {
      useDefaultConditions = true;
      const w = await world();
      await consent(w);
      const source = await connectDevice(serverA(), w.bedroom);
      const living = await connectDevice(serverB(), w.living);

      const incidentId = await startIncident(w);

      const fromSource = (await source.waitFor("STREAM_START"))[0]!;
      const fromLiving = (await living.waitFor("STREAM_START"))[0]!;
      expectPublishOnly(fromSource.payload as never, incidentId, w.bedroom.id);
      expectPublishOnly(fromLiving.payload as never, incidentId, w.living.id);
      // 사건 모드 시작 다음에 송출 지시가 옵니다.
      expect(living.types().indexOf("INCIDENT_MODE_START")).toBeLessThan(living.types().indexOf("STREAM_START"));
      await quiet();
      expect(source.of("STREAM_START")).toHaveLength(1);
      expect(living.of("STREAM_START")).toHaveLength(1);
      // FCM에는 지시 내용이 없습니다(CHECK_STATE만). 끊겨 있던 부엌 카메라는 상태 조회로 자기 송출 토큰을 받습니다.
      expect(push.sent).toEqual([{ token: w.kitchen.fcmToken, data: { command: "CHECK_STATE" } }]);
      expectPublishOnly(await getStream(w.kitchen), incidentId, w.kitchen.id);
    });

    it("영상에 동의하지 않은 대상자의 사건에는 STREAM_START를 보내지 않고 상태 조회의 stream도 null이다", async () => {
      useDefaultConditions = true;
      const w = await world();
      const living = await connectDevice(serverA(), w.living);
      await startIncident(w);
      await living.waitFor("INCIDENT_MODE_START");
      await quiet();
      expect(living.of("STREAM_START")).toHaveLength(0);
      expect(await getStream(w.living)).toBeNull();
    });

    it("다시 연결해 AUTH를 마친 기기에 사건 모드와 함께 송출 지시를 다시 보낸다", async () => {
      useDefaultConditions = true;
      const w = await world();
      await consent(w);
      const incidentId = await startIncident(w);
      const kitchen = await connectDevice(serverB(), w.kitchen);
      const again = (await kitchen.waitFor("STREAM_START"))[0]!;
      expectPublishOnly(again.payload as never, incidentId, w.kitchen.id);
      expect(kitchen.types()).toEqual(["AUTH_RESULT", "INCIDENT_MODE_START", "STREAM_START"]);
    });

    it("사건이 끝나면(사건 모드가 이어져도) 송출 지시를 내지 않는다", async () => {
      const w = await world();
      await consent(w);
      conditions.CHAIN = true;
      const incidentId = await startIncident(w);
      expectPublishOnly(await getStream(w.living), incidentId, w.living.id);
      // 닫은 뒤 확인으로 사건 모드는 이어지지만 사건은 끝남(F-INC-07)
      await db.update(incidents).set({ status: "DISMISSED", closedAt: new Date() }).where(eq(incidents.id, incidentId));
      conditions.CHAIN = false;
      conditions.CLOSE_CHECK = true;
      const res = await serverA().app.inject({ method: "GET", url: `/api/v1/devices/${w.living.id}/state`, headers: { authorization: `Bearer ${w.living.token}` } });
      expect(res.json().data).toMatchObject({ incidentMode: true, incidentId, stream: null });
    });

    it("1차 알림 뒤 아무도 열람하지 않아도 송출 지시를 낼 때 방 행과 만료 메시지(LINK_EXPIRE·LIVE_ROOM_CLOSE)를 만들어, 열람 시간이 끝나면 방이 닫히게 한다", async () => {
      useDefaultConditions = true;
      const w = await world();
      await consent(w);
      const incidentId = await startIncident(w);
      // 1차 알림 전: 방 행을 만들지 않는다(열람 시간이 아직 시작하지 않음)
      expectPublishOnly(await getStream(w.living), incidentId, w.living.id);
      expect(await db.select().from(liveRooms).where(eq(liveRooms.incidentId, incidentId))).toHaveLength(0);

      const step1At = new Date(Date.now() - 60_000);
      await db.update(incidents).set({ step1NotifiedAt: step1At }).where(eq(incidents.id, incidentId));
      const claims = decodeJwt((await getStream(w.living))!.token);
      const [room] = await db.select().from(liveRooms).where(eq(liveRooms.incidentId, incidentId));
      expect(room).toMatchObject({ roomName: `incident-${incidentId}`, isVideoEnabled: true, closedAt: null });
      expect(room!.expiresAt.getTime()).toBe(step1At.getTime() + config.incident.live_link_ttl_min * 60_000);
      expect(claims.exp).toBeLessThanOrEqual(Math.ceil(room!.expiresAt.getTime() / 1000));
      const expiry = (await db.select().from(outboxMessages).where(sql`${outboxMessages.envelope}->>'incidentId' = ${incidentId}`)).filter((m) =>
        ["LINK_EXPIRE", "LIVE_ROOM_CLOSE"].includes(m.messageType),
      );
      expect(expiry.map((m) => m.messageType).sort()).toEqual(["LINK_EXPIRE", "LIVE_ROOM_CLOSE"]);
      // 다시 조회해도 방 행과 만료 메시지를 더 만들지 않는다
      await getStream(w.kitchen);
      expect(await db.select().from(liveRooms).where(eq(liveRooms.incidentId, incidentId))).toHaveLength(1);
    });

    it("열람 시간이 끝났으면(방이 닫힘, 또는 방 없이 1차 알림 뒤 live_link_ttl_min분이 지남) 송출 지시를 내지 않고, 연장한 방이면 남은 시간까지 토큰을 준다", async () => {
      useDefaultConditions = true;
      const ttlMin = config.incident.live_link_ttl_min;
      // 방 없이 1차 알림 뒤 열람 시간이 지난 사건
      const late = await world();
      await consent(late);
      const lateId = await startIncident(late);
      await db.update(incidents).set({ step1NotifiedAt: new Date(Date.now() - (ttlMin * 60 + 5) * 1000) }).where(eq(incidents.id, lateId));
      expect(await getStream(late.living)).toBeNull();
      expect(await db.select().from(liveRooms).where(eq(liveRooms.incidentId, lateId))).toHaveLength(0);

      // 방 행이 있고 연장되어 만료가 뒤로 감 → 토큰 유효시간이 남은 시간을 따름. 방이 닫히면 null
      const w = await world();
      await consent(w);
      const incidentId = await startIncident(w);
      const extendedSec = ttlMin * 60 + 120;
      const [room] = await db
        .insert(liveRooms)
        .values({ incidentId, roomName: `incident-${incidentId}`, openedAt: new Date(), expiresAt: new Date(Date.now() + extendedSec * 1000), isVideoEnabled: true, extendCount: 1 })
        .returning();
      const claims = decodeJwt((await getStream(w.living))!.token);
      expect(claims.exp - claims.nbf).toBeGreaterThan(ttlMin * 60);
      expect(claims.exp - claims.nbf).toBeLessThanOrEqual(extendedSec);
      await db.update(liveRooms).set({ closedAt: new Date(), closeReason: "TIME_OVER" }).where(eq(liveRooms.id, room!.id));
      expect(await getStream(w.living)).toBeNull();
    });
  });

  // ── GET /devices/{deviceId}/state ──────────────────────────────────────

  describe("GET /api/v1/devices/{deviceId}/state", () => {
    const getState = (server: { app: FastifyInstance }, device: { id: string }, token: string | null, query = "") =>
      server.app.inject({
        method: "GET",
        url: `/api/v1/devices/${device.id}/state${query}`,
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });

    it("체인이 진행 중이면 사건 모드를 유지하고, 응답에 서버 시각과 recoveryPending·recheckRequestId를 싣는다", async () => {
      useDefaultConditions = true;
      const w = await world();
      const incidentId = await startIncident(w);
      const res = await getState(serverB(), w.living, w.living.token, "?posture=LYING&seq=3");
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toEqual({ incidentMode: true, incidentId, recoveryPending: false, recheckRequestId: null, stream: null });
      expect(Date.parse(res.json().meta.serverTime)).not.toBeNaN();
      expect(res.json().meta.traceId).toBe(res.headers["x-trace-id"]);

      const requestId = await serverA().rt.rechecks.issueRecheckRequest({ incidentId, recipientId: w.recipientId, traceId: "t" });
      expect((await getState(serverA(), w.bedroom, w.bedroom.token)).json().data.recheckRequestId).toBe(requestId);
    });

    it("회복 확인 대기·119(모의) 전환 사건은 체인 진행으로 보지 않아 사건 모드를 유지하지 않는다. 회복 확인 대기면 recoveryPending이 참", async () => {
      useDefaultConditions = true;
      const w = await world();
      const incidentId = await startIncident(w);
      await db.update(incidents).set({ status: "RECOVERY_PENDING" }).where(eq(incidents.id, incidentId));
      let data = (await getState(serverA(), w.bedroom, w.bedroom.token)).json().data;
      expect(data).toEqual({ incidentMode: false, incidentId: null, recoveryPending: true, recheckRequestId: null, stream: null });
      await db.update(incidents).set({ status: "ESCALATED_119" }).where(eq(incidents.id, incidentId));
      data = (await getState(serverA(), w.bedroom, w.bedroom.token)).json().data;
      expect(data).toMatchObject({ incidentMode: false, recoveryPending: false });
    });

    it("유지 판정 함수의 가짜 조건이 남아 있으면 끝난 사건도 유지하고, 모두 끝나면 멈춘다. 중지 지시와 같은 답이다", async () => {
      const { w, incidentId } = await (async () => {
        const w2 = await world();
        const id = await startIncident(w2);
        await db.update(incidents).set({ status: "RESOLVED", closedAt: new Date() }).where(eq(incidents.id, id));
        return { w: w2, incidentId: id };
      })();
      conditions.RESPONSE = true;
      expect((await getState(serverA(), w.bedroom, w.bedroom.token)).json().data).toMatchObject({ incidentMode: true, incidentId });
      conditions.RESPONSE = false;
      expect((await getState(serverA(), w.bedroom, w.bedroom.token)).json().data).toMatchObject({ incidentMode: false, incidentId: null });
    });

    it("사건이 없는 대상자는 사건 모드가 아니다", async () => {
      const w = await world();
      expect((await getState(serverA(), w.bedroom, w.bedroom.token)).json().data).toEqual({
        incidentMode: false,
        incidentId: null,
        recoveryPending: false,
        recheckRequestId: null,
        stream: null,
      });
    });

    // ── 자세 요약 (F-ESC-11, #177) ──────────────────────────────────────

    describe("자세 요약(posture)", () => {
      const q = (extra: Record<string, string | number>) => `?${new URLSearchParams(Object.entries(extra).map(([k, v]): [string, string] => [k, String(v)])).toString()}`;
      async function summarySetup() {
        useDefaultConditions = true;
        const w = await world();
        const incidentId = await startIncident(w);
        const requestId = (await serverA().rt.rechecks.issueRecheckRequest({ incidentId, recipientId: w.recipientId, traceId: "trace-summary" }))!;
        return { w, incidentId, requestId };
      }

      it("재확인 중 요청 번호·순번이 맞는 요약은 받아 저장하고, 사건에 감지 폰 보고와 받은 시각을 남긴다", async () => {
        const { w, incidentId, requestId } = await summarySetup();
        const res = await getState(serverA(), w.bedroom, w.bedroom.token, q({ posture: "LYING", recheckRequestId: requestId, seq: 1 }));
        expect(res.statusCode).toBe(200);
        expect(res.json().data).toEqual({ incidentMode: true, incidentId, recoveryPending: false, recheckRequestId: requestId, stream: null });
        expect(await readPostureSummaries(redis, incidentId)).toEqual([expect.objectContaining({ deviceId: w.bedroom.id, requestId, posture: "LYING" })]);
        // 좌표가 한 번도 없었으므로 실시간 경로가 끊긴 것으로 보고 사건에 남긴다.
        const row = await incidentOf(incidentId);
        expect(row.postureSummary).toBe("LYING");
        expect(row.postureSummaryAt).not.toBeNull();
        expect(row.recheckLastSeq).toBe(1);
        // 요약은 좌표가 아니므로 검사를 통과한 좌표가 왔다고 표시하지 않는다("판정 불가" 근거는 그대로).
        expect(await readIncidentJudgment(redis, incidentId, scheduler.now())).toMatchObject({ isUndeterminable: true });
      });

      it("요청 번호가 틀린 요약은 409 RECHECK_DATA_REJECTED이고 저장하지 않으며 새 좌표를 요청한다", async () => {
        const { w, incidentId, requestId } = await summarySetup();
        const res = await getState(serverA(), w.bedroom, w.bedroom.token, q({ posture: "SIT_OR_STAND", recheckRequestId: randomUUID(), seq: 1 }));
        expect(res.statusCode).toBe(409);
        expect(res.json().error.code).toBe("RECHECK_DATA_REJECTED");
        expect(await readPostureSummaries(redis, incidentId)).toEqual([]);
        expect((await incidentOf(incidentId)).postureSummary).toBeNull();
        const after = await incidentOf(incidentId);
        expect(after.recheckRequestId).not.toBe(requestId); // 새 요청이 나감
        expect(await eventsOf(incidentId, "RECHECK_DATA_REJECTED")).toHaveLength(1);
      });

      it("순번이 이미 받은 것보다 늘지 않은 요약은 409이다. 순번은 같은 폰의 좌표와 이어 센다", async () => {
        const { w, incidentId, requestId } = await summarySetup();
        const bedroom = await connectDevice(serverA(), w.bedroom);
        bedroom.send("SKELETON_FRAME", frame(incidentId, w.bedroom.id, { recheckRequestId: requestId, seq: 5 }));
        await eventually(async () => (await incidentOf(incidentId)).recheckLastSeq === 5, "순번 5");
        const same = await getState(serverA(), w.bedroom, w.bedroom.token, q({ posture: "LYING", recheckRequestId: requestId, seq: 5 }));
        expect(same.statusCode).toBe(409);
        // 거부하면 새 요청이 나가고 순번은 처음부터 다시 센다(부록 B 270번). 낡은 번호의 요약은 새 요청을 또 내지 않고 거부한다.
        const renewed = (await incidentOf(incidentId)).recheckRequestId!;
        expect(renewed).not.toBe(requestId);
        const stale = await getState(serverA(), w.bedroom, w.bedroom.token, q({ posture: "LYING", recheckRequestId: requestId, seq: 6 }));
        expect(stale.statusCode).toBe(409);
        expect((await incidentOf(incidentId)).recheckRequestId).toBe(renewed);
        const next = await getState(serverA(), w.bedroom, w.bedroom.token, q({ posture: "LYING", recheckRequestId: renewed, seq: 1 }));
        expect(next.statusCode).toBe(200);
        expect((await incidentOf(incidentId)).recheckLastSeq).toBe(1);
      });

      it("재확인 중인데 요청 번호 없이 온 요약은 오류가 아니다. 응답으로 번호를 알려 주고 재확인에는 쓰지 않는다", async () => {
        const { w, incidentId, requestId } = await summarySetup();
        const res = await getState(serverA(), w.bedroom, w.bedroom.token, q({ posture: "LYING", seq: 1 }));
        expect(res.statusCode).toBe(200);
        expect(res.json().data.recheckRequestId).toBe(requestId);
        expect(await readPostureSummaries(redis, incidentId)).toEqual([expect.objectContaining({ requestId: null })]);
        expect(await eventsOf(incidentId, "RECHECK_DATA_REJECTED")).toHaveLength(0);
        expect((await incidentOf(incidentId)).recheckRequestId).toBe(requestId); // 새 요청 없음
      });

      it("재확인 중이 아니면 요약을 요청 번호 없이 저장한다. 실시간 좌표가 10초 안에 있으면 사건에 남기지 않고, 남아 있던 것도 지운다", async () => {
        useDefaultConditions = true;
        const w = await world();
        const incidentId = await startIncident(w);
        await getState(serverA(), w.bedroom, w.bedroom.token, q({ posture: "LYING", seq: 0 }));
        expect(await readPostureSummaries(redis, incidentId)).toEqual([expect.objectContaining({ requestId: null, posture: "LYING" })]);
        expect((await incidentOf(incidentId)).postureSummary).toBe("LYING");

        const bedroom = await connectDevice(serverA(), w.bedroom);
        bedroom.send("SKELETON_FRAME", frame(incidentId, w.bedroom.id));
        await eventually(async () => (await readIncidentJudgment(redis, incidentId, scheduler.now())).lastFrameAt !== null, "좌표");
        await getState(serverA(), w.bedroom, w.bedroom.token, q({ posture: "SIT_OR_STAND", seq: 0 }));
        expect((await incidentOf(incidentId)).postureSummary).toBeNull();
      });

      it("사건 모드가 아니면 요약을 저장하지 않는다", async () => {
        const w = await world();
        const res = await getState(serverA(), w.bedroom, w.bedroom.token, q({ posture: "LYING", seq: 0 }));
        expect(res.statusCode).toBe(200);
        expect(res.json().data.incidentMode).toBe(false);
      });

      it("요약이 아닌 자세, 순번 없는 요청 번호, 요청 번호만 있는 호출은 400이다. 좌표 칸은 버린다", async () => {
        const { w, incidentId, requestId } = await summarySetup();
        for (const query of [q({ posture: "STANDING" }), q({ posture: "LYING", recheckRequestId: requestId }), q({ recheckRequestId: requestId, seq: 1 }), q({ posture: "LYING", recheckRequestId: "x", seq: 1 })]) {
          const res = await getState(serverA(), w.bedroom, w.bedroom.token, query);
          expect(res.statusCode, query).toBe(400);
          expect(res.json().error.code).toBe("VALIDATION_FAILED");
        }
        const ok = await getState(serverA(), w.bedroom, w.bedroom.token, q({ posture: "LYING", recheckRequestId: requestId, seq: 1, lm: "[[0,0,0]]" }));
        expect(ok.statusCode).toBe(200);
        expect(JSON.stringify(await readPostureSummaries(redis, incidentId))).not.toContain("lm");
      });
    });

    it("기기 토큰이 없거나 다른 기기의 토큰이거나 폐기됐으면 401", async () => {
      const w = await world();
      expect((await getState(serverA(), w.bedroom, null)).statusCode).toBe(401);
      expect((await getState(serverA(), w.bedroom, w.living.token)).statusCode).toBe(401);
      await db.update(devices).set({ status: "REVOKED", revokedAt: new Date() }).where(eq(devices.id, w.living.id));
      const revoked = await getState(serverA(), w.living, w.living.token);
      expect(revoked.statusCode).toBe(401);
      expect(revoked.json().error.code).toBe("DEVICE_TOKEN_REVOKED");
    });
  });
});
