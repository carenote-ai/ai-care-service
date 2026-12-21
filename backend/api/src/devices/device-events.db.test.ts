import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createFieldCipher,
  createLogger,
  createMemoryDedupe,
  createOpsAlerter,
  FakeOpsAlertTransport,
  issueAccessToken,
  loadConfig,
  type OpsAlertInput,
} from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createPushSendHandler, createFakeDispatcher } from "@ai-care/shared/notification";
import { createOutbox, processQueueMessage } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";
import { signDeviceToken } from "./device-token.js";
import type { FallConfig, FallConfigResolver } from "./fall-verification.js";
import { EVENT_TOO_OLD_SEC } from "./fall-verification.js";

// 이슈 #100 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// SQS는 보낸 본문만 모으는 가짜, 운영 알림(Discord)은 부른 입력만 모으는 가짜입니다.
// 숫자는 설정 파일의 값을 읽어 기대값을 계산합니다(#150 결정).

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const fall = config.fall;
const SECRET = randomBytes(24).toString("hex");
const RECIPIENT_NAME = "가명대상자";

const {
  agencies,
  auditLogs,
  devices,
  guardians,
  incidentClips,
  incidentDevices,
  incidentEvents,
  incidents,
  notifications,
  outboxMessages,
  pushTokens,
  recipientAssignments,
  recipients,
  userAbsences,
  users,
} = schema;

type Db = ReturnType<typeof drizzle<typeof schema>>;

describe.skipIf(!TEST_DB_URL)("감지 이벤트 서버 검증과 사건 생성·병합 (#100)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  /** 사건 상세 응답까지 확인하는 시험용. 기기 이벤트 쪽 `app`과 같은 DB를 봅니다. */
  let detailApp: FastifyInstance;
  const sent: string[] = [];
  const opsAlerts: OpsAlertInput[] = [];
  /** 서비스가 남긴 로그 줄(JSON). 병합과 추가 감지의 구분은 로그에만 남습니다(#561). */
  const logLines: string[] = [];
  /** 시험마다 바꾸는 설정 버전 조회. 기본은 지금 설정만 압니다. */
  let versions = new Map<string, FallConfig>();
  const resolve: FallConfigResolver = (v) => versions.get(v) ?? null;
  /** 서버 현재 설정 버전(#406 `CONFIG_STALE`). null이면 견주지 않습니다(이 기능 전의 시험과 같음). */
  let currentVersion: string | null = null;
  /** 서버는 요청 때 DB에서 버전을 읽습니다(#673). 기본은 `currentVersion`을 그대로 돌려줍니다. */
  let readCurrentVersion: () => string | null | Promise<string | null> = () => currentVersion;

  /** 대상자 ID → 대상자 폰 ID(본인 확인 시험용, #170) */
  const phoneOf = new Map<string, string>();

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
    const logger = createLogger({ service: "test", write: (line) => void logLines.push(line) });
    const outbox = createOutbox({
      db,
      sqs: { send: async (_queue, body) => void sent.push(body) },
      config: config.outbox,
      logger,
    });
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      deviceEvents: {
        db,
        outbox,
        config,
        resolveFallConfig: resolve,
        currentConfigVersion: () => readCurrentVersion(),
        verifyDeviceToken: (await import("./device-token.js")).createDeviceTokenVerifier(SECRET),
        sendOpsAlert: async (input) => {
          opsAlerts.push(input);
          return { status: "SENT", attempts: 1 };
        },
        logger,
        // 본인 확인(#170): 시험이 고른 대상자만 대상자 폰이 하나 있는 것으로 봅니다.
        recipientPhones: { listActivePhones: async (_db, recipientId) => (phoneOf.has(recipientId) ? [phoneOf.get(recipientId)!] : []) },
      },
    });
    detailApp = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      incidents: {
        db,
        config,
        jwtSecret: SECRET,
        cipher: createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) }),
        logger,
        incidentUpdated: async () => undefined,
      },
    });
  });

  afterAll(async () => {
    await detailApp?.close();
    await app?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(() => {
    versions = new Map([["v-current", fall]]);
    currentVersion = null;
    readCurrentVersion = () => currentVersion;
    sent.length = 0;
    opsAlerts.length = 0;
    logLines.length = 0;
  });

  // ── 자료 ───────────────────────────────────────────────────────────────

  async function createUser(agencyId: string | null, role: "CARE_WORKER" | "GUARDIAN") {
    const [user] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: "가명담당자",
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

  interface World {
    recipientId: string;
    first: string;
    second: string;
    guardian: string;
    deviceA: { id: string; token: string };
    deviceB: { id: string; token: string };
  }

  /** 대상자 1명, 1·2차 담당자, 보호자 1명, 카메라 2대. #90 API를 기다리지 않고 표에 직접 넣습니다(#150). */
  async function world(options: { isGuardianAlertEnabled?: boolean; isDemo?: boolean; status?: "ACTIVE" | "INACTIVE" } = {}): Promise<World> {
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: `R-${randomUUID()}`,
        name: RECIPIENT_NAME,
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
        isGuardianAlertEnabled: options.isGuardianAlertEnabled ?? true,
        status: options.status ?? "ACTIVE",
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
    // 토큰이 없는 보호자에게는 `PUSH_SEND`를 만들지 않으므로(F-NTF-02, #562) 보호자 발송을 보는 이 시험에서는 토큰을 등록해 둡니다.
    await db.insert(pushTokens).values({ userId: guardian.id, fcmToken: `test-token-${randomUUID()}`, platform: "android", isNotificationEnabled: true, isEmergencyChannelEnabled: true });
    const device = async (label: string) => {
      const tokenId = randomUUID();
      const [row] = await db
        .insert(devices)
        .values({
          recipientId: recipient!.id,
          location: "BEDROOM",
          label,
          status: "ACTIVE",
          tokenId,
          appVersion: "1.0.0",
          isDemoModeAllowed: options.isDemo ?? false,
        })
        .returning();
      return { id: row!.id, token: signDeviceToken({ deviceId: row!.id, tokenId }, SECRET) };
    };
    return {
      recipientId: recipient!.id,
      first: first.id,
      second: second.id,
      guardian: guardian.id,
      deviceA: await device("안방"),
      deviceB: await device("거실"),
    };
  }

  // ── 이벤트 ─────────────────────────────────────────────────────────────

  const strongFeatures = () => ({
    hipDropSpeed: (fall.hip_drop_ratio / fall.hip_drop_window_sec) * 2,
    torsoAngleChangeDeg: fall.torso_change_deg + 10,
    torsoAngleChangeSec: fall.torso_change_window_sec / 2,
    boxRatioFlipped: true,
    stillSec: fall.still_after_lying_sec + 1,
  });
  const fullScore = fall.weight_hip_drop + fall.weight_torso_change + fall.weight_box_flip + fall.weight_still;

  /** `lateSec`: 보낸 때 − 확정한 때. 기기 시각은 서버와 일부러 어긋나게(`skewSec`) 둘 수 있습니다. */
  function fallEvent(options: { lateSec?: number; skewSec?: number; eventId?: string; score?: number; features?: object; configVersion?: string; extra?: object; clipVersion?: 1 | 2 } = {}) {
    const sentAt = Date.now() + (options.skewSec ?? 0) * 1000;
    const confirmedAt = sentAt - (options.lateSec ?? 2) * 1000;
    const occurredAt = confirmedAt - fall.still_after_lying_sec * 1000;
    const fps = 15;
    const lm = Array.from({ length: 33 }, () => (options.clipVersion === 2 ? [0.5, 0.5, -0.42, 0.9] : [0.5, 0.5, 0.9]));
    const count = fps * (fall.clip_before_sec + fall.clip_after_sec);
    return {
      eventId: options.eventId ?? randomUUID(),
      type: "FALL_DETECTED",
      occurredAt: new Date(occurredAt).toISOString(),
      sentAt: new Date(sentAt).toISOString(),
      configVersion: options.configVersion ?? "v-current",
      payload: {
        confirmedAt: new Date(confirmedAt).toISOString(),
        score: options.score ?? fullScore,
        features: { ...strongFeatures(), ...options.features },
        clip: {
          fps,
          startAt: new Date(occurredAt - (fall.clip_before_sec + fall.clip_after_sec) * 1000).toISOString(),
          frames: Array.from({ length: count }, (_, i) => ({ t: Math.round((i * 1000) / fps), posture: i === count - 1 ? "LYING" : "STANDING", lm })),
          ...(options.clipVersion ? { schemaVersion: options.clipVersion } : {}),
        },
      },
      ...options.extra,
    };
  }

  function post(device: { id: string; token: string }, body: object) {
    return app.inject({
      method: "POST",
      url: `/api/v1/devices/${device.id}/events`,
      headers: { authorization: `Bearer ${device.token}` },
      payload: body,
    });
  }

  const incidentsOf = (recipientId: string) => db.select().from(incidents).where(eq(incidents.recipientId, recipientId));
  const notificationsOf = (incidentId: string) => db.select().from(notifications).where(eq(notifications.incidentId, incidentId));
  const outboxOf = async (incidentId: string) =>
    (await db.select().from(outboxMessages)).filter((row) => (row.envelope as { incidentId?: string }).incidentId === incidentId);

  // ── 시험 ───────────────────────────────────────────────────────────────

  describe("정상 이벤트", () => {
    it.each([
      { name: "버전 2는 z까지 그대로, 2로", clipVersion: 2 as const, stored: 2, joint: [0.5, 0.5, -0.42, 0.9] },
      { name: "버전 1은 1로", clipVersion: 1 as const, stored: 1, joint: [0.5, 0.5, 0.9] },
      { name: "버전을 보내지 않은 옛 클립은 1로", clipVersion: undefined, stored: 1, joint: [0.5, 0.5, 0.9] },
    ])("클립 형식 버전: $name 저장한다 (#817)", async ({ clipVersion, stored, joint }) => {
      const w = await world();
      const res = await post(w.deviceA, fallEvent(clipVersion ? { clipVersion } : {}));
      expect(res.statusCode).toBe(201);
      const [clip] = await db.select().from(incidentClips).where(eq(incidentClips.incidentId, res.json().data.incidentId));
      expect(clip!.schemaVersion).toBe(stored);
      expect((clip!.frames as { lm: number[][] }[])[0]!.lm[0]).toEqual(joint);
    });

    it("201과 사건 ID가 오고, 사건·카메라·좌표·다음 동작·1차와 보호자 알림·아웃박스가 함께 저장된다", async () => {
      const w = await world();
      const res = await post(w.deviceA, fallEvent());
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.data).toEqual({ incidentId: expect.any(String), merged: false, incidentMode: true });
      expect(Date.parse(body.meta.serverTime)).not.toBeNaN();
      expect(body.meta.traceId).toBe(res.headers["x-trace-id"]);

      const [incident] = await incidentsOf(w.recipientId);
      expect(incident).toMatchObject({
        id: body.data.incidentId,
        type: "FALL",
        status: "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        verification: "OK",
        currentStep: 1,
        timerPhase: "READ",
        isTest: false,
        traceId: body.meta.traceId,
        configVersion: "v-current",
        lateBySec: 2,
      });
      expect(incident!.displayNo).toMatch(/^FALL-\d{8}-\d{4}$/);
      expect(incident!.timerDueAt!.getTime() - incident!.stepEnteredAt!.getTime()).toBe(config.alert.read_timeout_sec * 1000);
      expect(incident!.stepEnteredAt!.getTime()).toBe(incident!.receivedAt.getTime());

      expect(await db.select().from(incidentDevices).where(eq(incidentDevices.incidentId, incident!.id))).toMatchObject([
        { deviceId: w.deviceA.id, eventType: "FALL_DETECTED" },
      ]);
      const [clip] = await db.select().from(incidentClips).where(eq(incidentClips.incidentId, incident!.id));
      expect(clip).toMatchObject({ deviceId: w.deviceA.id, fps: 15, schemaVersion: 1, landmarkModel: "mediapipe-pose-33" });

      const notes = await notificationsOf(incident!.id);
      expect(notes.map((n) => [n.userId, n.type, n.channel, n.step, n.status]).sort()).toEqual(
        [
          [w.first, "INCIDENT_STEP", "EMERGENCY", 1, "QUEUED"],
          [w.guardian, "INCIDENT_GUARDIAN", "EMERGENCY", null, "QUEUED"],
        ].sort(),
      );
      const step = notes.find((n) => n.type === "INCIDENT_STEP")!;
      expect(step.title).toBe(`[낙상 의심] ${RECIPIENT_NAME} 님`);
      expect(step.body).toMatch(/^안방 · \d{2}:\d{2} 감지\. 지금 확인해 주세요\.$/);

      const out = await outboxOf(incident!.id);
      const pushes = out.filter((o) => o.messageType === "PUSH_SEND");
      expect(pushes.map((o) => [o.queue, (o.envelope as { payload: object }).payload]).sort()).toEqual(
        [
          ["EMERGENCY", { notificationId: step.id, step: 1, target: "ASSIGNEE" }],
          ["EMERGENCY", { notificationId: notes.find((n) => n.type === "INCIDENT_GUARDIAN")!.id, step: null, target: "GUARDIAN" }],
        ].sort(),
      );
      // 같은 트랜잭션에 1단계 확인 타이머(#103): 단계에 들어간 시각 + read_timeout_sec, SQS 지연 read_timeout_sec
      const timers = out.filter((o) => o.messageType === "ESCALATION_TIMER");
      expect(timers.map((o) => [o.queue, o.delaySec, (o.envelope as { idempotencyKey: string }).idempotencyKey, (o.envelope as { payload: object }).payload])).toEqual([
        [
          "EMERGENCY",
          config.alert.read_timeout_sec,
          `ESCALATION_TIMER:${incident!.id}:1:READ`,
          { step: 1, phase: "READ", seq: 0, dueAt: incident!.timerDueAt!.toISOString() },
        ],
      ]);
      expect(incident!.timerDueAt!.getTime() - incident!.stepEnteredAt!.getTime()).toBe(config.alert.read_timeout_sec * 1000);
      // 커밋 직후 바로 발행했고, 메시지에는 이름이 없다
      expect(sent).toHaveLength(3);
      expect(sent.join("")).not.toContain(RECIPIENT_NAME);
      expect(out.every((o) => (o.envelope as { traceId: string }).traceId === incident!.traceId)).toBe(true);
      // 보통의 사건 생성만으로는 이력이 생기지 않는다
      expect(await db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, incident!.id))).toHaveLength(0);
    });

    it("사건 하나의 traceId가 API 요청 로그, SQS 메시지, 워커 처리 로그에 같은 값으로 남는다 (F-OPS-03, #168)", async () => {
      const w = await world();
      const res = await post(w.deviceA, fallEvent());
      expect(res.statusCode).toBe(201);
      const traceId = res.json().meta.traceId as string;
      const [incident] = await incidentsOf(w.recipientId);
      expect(incident!.traceId).toBe(traceId);

      // API 로그: 요청 로그와 낙상 이벤트 처리 로그
      const apiRecords = logLines.map((line) => JSON.parse(line) as { traceId?: string; msg?: string });
      expect(apiRecords.filter((r) => r.traceId === traceId).map((r) => r.msg)).toEqual(expect.arrayContaining(["요청 처리"]));

      // SQS에 실린 1차 알림 메시지를 워커와 같은 처리 함수(긴급 워커의 PUSH_SEND 처리기)로 처리하고, 워커 쪽 로그를 따로 모읍니다.
      const body = sent.find((b) => (JSON.parse(b) as { type: string; payload: { step?: number } }).type === "PUSH_SEND" && JSON.parse(b).payload.step === 1)!;
      expect((JSON.parse(body) as { traceId: string }).traceId).toBe(traceId);
      const workerLines: string[] = [];
      const workerLogger = createLogger({ service: "worker", write: (line) => void workerLines.push(line) });
      const outcome = await processQueueMessage(
        {
          db,
          sqs: { delete: async () => undefined },
          queue: "EMERGENCY",
          handler: createPushSendHandler({ db, dispatcher: createFakeDispatcher(), logger: workerLogger, dispatchTimeoutSec: config.alert.fcm_timeout_sec }),
          logger: workerLogger,
        },
        { sqsMessageId: "sqs-1", receiptHandle: "rh-1", body, receiveCount: 1 },
      );
      expect(outcome).toBe("PROCESSED");
      const workerRecords = workerLines.map((line) => JSON.parse(line) as { traceId?: string; msg?: string; service?: string });
      expect(workerRecords.filter((r) => r.traceId === traceId).map((r) => r.msg)).toEqual(expect.arrayContaining(["알림 발송기가 받음", "메시지 처리 완료"]));
      expect(workerRecords.every((r) => r.service === "worker")).toBe(true);
    });

    it("대상자 폰이 있으면 본인 확인(SELF_CHECK)을 대상자 폰에 긴급 채널로 함께 넣는다 (#170)", async () => {
      const w = await world();
      // 알림 행의 `recipient_device_id`는 `recipient_devices`를 가리키는 외래 키라(#169) 실제 행을 만듭니다.
      const [phone] = await db.insert(schema.recipientDevices).values({ recipientId: w.recipientId, tokenId: randomUUID(), appVersion: "1.0.0" }).returning();
      const phoneId = phone!.id;
      phoneOf.set(w.recipientId, phoneId);
      const res = await post(w.deviceA, fallEvent());
      const notes = await notificationsOf(res.json().data.incidentId);
      const selfChecks = notes.filter((n) => n.type === "SELF_CHECK");
      expect(selfChecks.map((n) => [n.recipientDeviceId, n.channel, n.userId, n.step])).toEqual([[phoneId, "EMERGENCY", null, null]]);
      phoneOf.delete(w.recipientId);
    });

    it("보호자 공유 알림이 꺼져 있으면 보호자 알림을 만들지 않는다", async () => {
      const w = await world({ isGuardianAlertEnabled: false });
      const res = await post(w.deviceA, fallEvent());
      const notes = await notificationsOf(res.json().data.incidentId);
      expect(notes.map((n) => n.type)).toEqual(["INCIDENT_STEP"]);
    });

    it("서버보다 앞선 확정 시각도 받고, 사건 시각은 서버가 받은 시각이다", async () => {
      const w = await world();
      const before = Date.now();
      const res = await post(w.deviceA, fallEvent({ skewSec: 3600 })); // 기기 시계가 1시간 빠름
      expect(res.statusCode).toBe(201);
      const [incident] = await incidentsOf(w.recipientId);
      expect(incident!.detectedAt.getTime()).toBe(incident!.receivedAt.getTime());
      expect(incident!.receivedAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect(incident!.receivedAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
      expect(incident!.confirmedAt!.getTime()).toBeGreaterThan(Date.now() + 3000 * 1000); // 기기 값은 그대로 남김
    });
  });

  describe("한 트랜잭션 (사건과 아웃박스 중 한쪽만 저장되는 경우가 없다)", () => {
    async function withFailingTrigger(table: string, run: () => Promise<void>) {
      await pool.query(`CREATE OR REPLACE FUNCTION test_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'test failure'; END $$ LANGUAGE plpgsql`);
      await pool.query(`CREATE TRIGGER test_fail BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION test_fail()`);
      try {
        await run();
      } finally {
        await pool.query(`DROP TRIGGER test_fail ON ${table}`);
      }
    }

    it("아웃박스 저장이 실패하면 사건도 남지 않는다", async () => {
      const w = await world();
      await withFailingTrigger("outbox_messages", async () => {
        expect((await post(w.deviceA, fallEvent())).statusCode).toBe(500);
      });
      expect(await incidentsOf(w.recipientId)).toHaveLength(0);
      expect(sent).toHaveLength(0);
    });

    it("사건 쪽(좌표) 저장이 실패하면 아웃박스도 남지 않는다", async () => {
      const w = await world();
      const before = (await db.select().from(outboxMessages)).length;
      await withFailingTrigger("incident_clips", async () => {
        expect((await post(w.deviceA, fallEvent())).statusCode).toBe(500);
      });
      expect(await incidentsOf(w.recipientId)).toHaveLength(0);
      expect((await db.select().from(outboxMessages)).length).toBe(before);
    });
  });

  describe("중복과 병합", () => {
    it("같은 이벤트 ID를 두 번 보내면 두 번째는 200과 처음 응답이고 사건은 1건이다", async () => {
      const w = await world();
      const event = fallEvent();
      const first = await post(w.deviceA, event);
      const second = await post(w.deviceA, { ...event, sentAt: new Date().toISOString() });
      expect(first.statusCode).toBe(201);
      expect(second.statusCode).toBe(200);
      expect(second.json().data).toEqual(first.json().data);
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
      expect(await db.select().from(incidentDevices).where(eq(incidentDevices.eventId, event.eventId))).toHaveLength(1);
    });

    it("같은 이벤트 ID가 동시에 와도 사건은 1건이다", async () => {
      const w = await world();
      const event = fallEvent();
      const results = await Promise.all([post(w.deviceA, event), post(w.deviceA, event), post(w.deviceA, event)]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 200, 201]);
      expect(new Set(results.map((r) => r.json().data.incidentId)).size).toBe(1);
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
    });

    it("30초 안에 두 카메라가 감지하면 사건 1건에 카메라 2대가 기록되고, 병합된 이벤트를 다시 보내도 처음 응답이다", async () => {
      const w = await world();
      const a = await post(w.deviceA, fallEvent());
      const eventB = fallEvent();
      const b = await post(w.deviceB, eventB);
      expect(b.statusCode).toBe(201);
      expect(b.json().data).toEqual({ incidentId: a.json().data.incidentId, merged: true, incidentMode: true });
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
      const cams = await db.select().from(incidentDevices).where(eq(incidentDevices.incidentId, a.json().data.incidentId));
      expect(cams.map((c) => c.deviceId).sort()).toEqual([w.deviceA.id, w.deviceB.id].sort());
      // 병합으로는 알림을 더 만들지 않는다
      expect(await notificationsOf(a.json().data.incidentId)).toHaveLength(2);
      const again = await post(w.deviceB, eventB);
      expect(again.statusCode).toBe(200);
      expect(again.json().data).toEqual(b.json().data);
    });

    it("두 카메라가 동시에 보내도 사건은 1건, 카메라는 2대다", async () => {
      const w = await world();
      const [a, b] = await Promise.all([post(w.deviceA, fallEvent()), post(w.deviceB, fallEvent())]);
      expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
      expect([a.json().data.merged, b.json().data.merged].sort()).toEqual([false, true]);
      const [incident] = await incidentsOf(w.recipientId);
      expect(await db.select().from(incidentDevices).where(eq(incidentDevices.incidentId, incident!.id))).toHaveLength(2);
    });

    it("30초가 지났어도 체인이 진행 중인 사건이 있으면 새 체인을 만들지 않고 추가 감지로 기록한다", async () => {
      const w = await world();
      const a = await post(w.deviceA, fallEvent());
      const id = a.json().data.incidentId as string;
      // 30초보다 오래된 2차 단계 사건으로 만듭니다.
      await pool.query(`UPDATE incidents SET status = 'NOTIFYING_2ND', detected_at = now() - make_interval(secs => $2) WHERE id = $1`, [
        id,
        config.incident.merge_window_sec + 60,
      ]);
      const outBefore = (await outboxOf(id)).length;
      const b = await post(w.deviceA, fallEvent());
      expect(b.json().data).toEqual({ incidentId: id, merged: true, incidentMode: true });
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
      expect(await db.select().from(incidentDevices).where(eq(incidentDevices.incidentId, id))).toHaveLength(2);
      expect((await outboxOf(id)).length).toBe(outBefore);
    });

    /** 마지막 낙상 처리 로그의 병합 구분(`MERGED`·`ADDITIONAL_DETECTION`, 새 사건이면 null) */
    const lastMergeKind = () => {
      const records = logLines.map((line) => JSON.parse(line) as { msg?: string; mergeKind?: string | null }).filter((r) => r.msg === "낙상 이벤트 처리");
      return records.at(-1)?.mergeKind;
    };

    it("진행 중 사건을 만든 지 incident.merge_window_sec 안의 감지는 병합, 지난 감지는 추가 감지이고, 설정값을 바꾸면 경계가 따라 바뀐다 (#561)", async () => {
      const w = await world();
      const window = config.incident.merge_window_sec;
      const a = await post(w.deviceA, fallEvent());
      const id = a.json().data.incidentId as string;
      expect(lastMergeKind()).toBeNull();

      // 사건을 만든 시각에서 설정값보다 조금 덜 지남: 병합
      const ageBy = (sec: number) => pool.query(`UPDATE incidents SET detected_at = now() - make_interval(secs => $2) WHERE id = $1`, [id, sec]);
      await ageBy(window - 5);
      const inside = await post(w.deviceB, fallEvent());
      expect(inside.json().data).toEqual({ incidentId: id, merged: true, incidentMode: true });
      expect(lastMergeKind()).toBe("MERGED");

      // 설정값보다 조금 더 지남: 추가 감지(새 사건·새 체인 없음)
      await ageBy(window + 5);
      const outBefore = (await outboxOf(id)).length;
      const outside = await post(w.deviceB, fallEvent());
      expect(outside.json().data).toEqual({ incidentId: id, merged: true, incidentMode: true });
      expect(lastMergeKind()).toBe("ADDITIONAL_DETECTION");
      expect((await outboxOf(id)).length).toBe(outBefore);

      // 같은 경과 시간이라도 설정값을 늘리면 병합으로 바뀝니다.
      config.incident.merge_window_sec = window + 60;
      try {
        await post(w.deviceA, fallEvent());
        expect(lastMergeKind()).toBe("MERGED");
        // 줄이면 다시 추가 감지입니다.
        config.incident.merge_window_sec = window - 10;
        await ageBy(window - 5);
        await post(w.deviceA, fallEvent());
        expect(lastMergeKind()).toBe("ADDITIONAL_DETECTION");
      } finally {
        config.incident.merge_window_sec = window;
      }
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
      // 병합과 추가 감지 모두 감지한 카메라 한 줄로 남습니다(07장 4-4).
      expect(await db.select().from(incidentDevices).where(eq(incidentDevices.incidentId, id))).toHaveLength(5);
    });

    it("다른 기기가 같은 이벤트 번호를 보내도 500이 아니고 각 기기의 사건이 되며, 다시 보내면 각자의 처음 응답이다 (#561)", async () => {
      const w = await world();
      const event = fallEvent();
      const a = await post(w.deviceA, event);
      expect(a.statusCode).toBe(201);
      const first = a.json().data.incidentId as string;
      // 진행 중 사건이 없게 끝냅니다.
      await pool.query(`UPDATE incidents SET status = 'RESOLVED', closed_at = now() WHERE id = $1`, [first]);

      const b = await post(w.deviceB, { ...event, sentAt: new Date().toISOString() });
      expect(b.statusCode).toBe(201);
      expect(b.json().data.merged).toBe(false);
      const second = b.json().data.incidentId as string;
      expect(second).not.toBe(first);
      const rows = await db.select().from(incidents).where(eq(incidents.sourceEventId, event.eventId));
      expect(rows.map((r) => [r.id, r.sourceDeviceId]).sort()).toEqual(
        [
          [first, w.deviceA.id],
          [second, w.deviceB.id],
        ].sort(),
      );
      const cams = await db.select().from(incidentDevices).where(eq(incidentDevices.eventId, event.eventId));
      expect(cams.map((c) => [c.incidentId, c.deviceId]).sort()).toEqual(
        [
          [first, w.deviceA.id],
          [second, w.deviceB.id],
        ].sort(),
      );

      const againA = await post(w.deviceA, event);
      expect(againA.statusCode).toBe(200);
      expect(againA.json().data).toEqual({ incidentId: first, merged: false, incidentMode: true });
      const againB = await post(w.deviceB, event);
      expect(againB.statusCode).toBe(200);
      expect(againB.json().data).toEqual({ incidentId: second, merged: false, incidentMode: true });
    });

    it("진행 중 사건에 다른 기기가 같은 이벤트 번호를 보내면 병합되고, 다시 보내도 병합 응답이다 (#561)", async () => {
      const w = await world();
      const event = fallEvent();
      const a = await post(w.deviceA, event);
      const id = a.json().data.incidentId as string;
      const b = await post(w.deviceB, event);
      expect(b.statusCode).toBe(201);
      expect(b.json().data).toEqual({ incidentId: id, merged: true, incidentMode: true });
      const again = await post(w.deviceB, event);
      expect(again.statusCode).toBe(200);
      expect(again.json().data).toEqual({ incidentId: id, merged: true, incidentMode: true });
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
      const [incident] = await incidentsOf(w.recipientId);
      expect(incident!.sourceDeviceId).toBe(w.deviceA.id);
    });

    it("source_device_id가 비어 있는 사건(마이그레이션 뒤 옛 버전이 만든 사건)을 같은 기기가 다시 보내면 처음 응답(merged: false)이고, 병합된 기기의 다시 보내기는 merged: true다 (#561)", async () => {
      const w = await world();
      const event = fallEvent();
      const a = await post(w.deviceA, event);
      const id = a.json().data.incidentId as string;
      const eventB = fallEvent();
      await post(w.deviceB, eventB);
      await pool.query(`UPDATE incidents SET source_device_id = NULL WHERE id = $1`, [id]);

      const againA = await post(w.deviceA, event);
      expect(againA.statusCode).toBe(200);
      expect(againA.json().data).toEqual({ incidentId: id, merged: false, incidentMode: true });
      const againB = await post(w.deviceB, eventB);
      expect(againB.statusCode).toBe(200);
      expect(againB.json().data).toEqual({ incidentId: id, merged: true, incidentMode: true });
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
    });

    it("진행 중 사건이 끝나는 것과 동시에 온 낙상은 끝난 사건에 붙지 않고 새 사건이 된다", async () => {
      const w = await world();
      const old = (await post(w.deviceA, fallEvent())).json().data.incidentId as string;
      // 다른 처리(조치 저장 등)가 사건을 끝내는 중이고 아직 커밋하지 않았습니다.
      const other = await pool.connect();
      try {
        await other.query("BEGIN");
        await other.query(`UPDATE incidents SET status = 'RESOLVED', closed_at = now() WHERE id = $1 AND status = 'NOTIFYING_1ST'`, [old]);
        const pending = post(w.deviceB, fallEvent());
        await new Promise((resolve) => setTimeout(resolve, 300));
        await other.query("COMMIT");
        const res = await pending;
        expect(res.statusCode).toBe(201);
        expect(res.json().data.merged).toBe(false);
        expect(res.json().data.incidentId).not.toBe(old);
      } finally {
        other.release();
      }
      expect(await db.select().from(incidentDevices).where(eq(incidentDevices.incidentId, old))).toHaveLength(1);
      const [created] = (await incidentsOf(w.recipientId)).filter((i) => i.id !== old);
      expect(created).toMatchObject({ status: "NOTIFYING_1ST", currentStep: 1 });
      expect((await notificationsOf(created!.id)).map((n) => n.type)).toContain("INCIDENT_STEP");
    });

    it("회복 확인 대기 중 낙상이 오면 새 사건이 생기고, 대기 사건은 '새 사건으로 이어짐'과 새 사건 번호를 남기고 끝난다", async () => {
      const w = await world();
      const old = (await post(w.deviceA, fallEvent())).json().data.incidentId as string;
      await pool.query(`UPDATE incidents SET status = 'RECOVERY_PENDING', chain_stopped_at = now() WHERE id = $1`, [old]);
      const res = await post(w.deviceA, fallEvent());
      expect(res.statusCode).toBe(201);
      const next = res.json().data.incidentId as string;
      expect(res.json().data.merged).toBe(false);
      expect(next).not.toBe(old);
      const [closed] = await db.select().from(incidents).where(eq(incidents.id, old));
      expect(closed).toMatchObject({ status: "RESOLVED", closeMethod: "NEW_INCIDENT", nextIncidentId: next, closedBy: null });
      expect(closed!.closedAt).not.toBeNull();
      const [created] = await db.select().from(incidents).where(eq(incidents.id, next));
      expect(created).toMatchObject({ status: "NOTIFYING_1ST", previousIncidentId: old });
      // 끝난 사건의 종료 후처리 메시지(F-INC-07)
      expect((await outboxOf(old)).map((o) => o.messageType)).toContain("INCIDENT_CLOSED");
    });

    it("119로 넘어간 사건에는 합치지 않고 새 사건을 만든다", async () => {
      const w = await world();
      const old = (await post(w.deviceA, fallEvent())).json().data.incidentId as string;
      await pool.query(`UPDATE incidents SET status = 'ESCALATED_119' WHERE id = $1`, [old]);
      const res = await post(w.deviceA, fallEvent());
      expect(res.json().data.merged).toBe(false);
      expect(res.json().data.incidentId).not.toBe(old);
      const [kept] = await db.select().from(incidents).where(eq(incidents.id, old));
      expect(kept!.status).toBe("ESCALATED_119");
    });

    it("진행 중인 장시간 누움 사건에 낙상이 오면 그 사건을 CHAIN으로 바꾸고 1차 알림부터 시작한다", async () => {
      const w = await world();
      const [lying] = await db
        .insert(incidents)
        .values({
          displayNo: `LYING-20990101-${randomUUID().slice(0, 8)}`,
          recipientId: w.recipientId,
          type: "LYING_LONG",
          status: "NOTIFYING_2ND",
          escalationMode: "CONFIRM_ONLY",
          isTest: false,
          traceId: randomUUID(),
          sourceEventId: randomUUID(),
          detectedAt: new Date(),
          receivedAt: new Date(),
          currentStep: 2,
        })
        .returning();
      const res = await post(w.deviceA, fallEvent());
      expect(res.json().data).toEqual({ incidentId: lying!.id, merged: true, incidentMode: true });
      const [changed] = await db.select().from(incidents).where(eq(incidents.id, lying!.id));
      expect(changed).toMatchObject({ escalationMode: "CHAIN", status: "NOTIFYING_1ST", currentStep: 1, timerPhase: "READ" });
      expect(changed!.timerDueAt!.getTime() - changed!.stepEnteredAt!.getTime()).toBe(config.alert.read_timeout_sec * 1000);
      expect((await notificationsOf(lying!.id)).map((n) => [n.type, n.step]).sort()).toEqual(
        [
          ["INCIDENT_GUARDIAN", null],
          ["INCIDENT_STEP", 1],
        ].sort(),
      );
      expect((await db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, lying!.id))).map((e) => e.kind)).toEqual(["STEP_CHANGED"]);
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
    });
  });

  describe("늦게 도착한 기록과 오래된 기록", () => {
    const staleSec = config.alert.stale_message_min * 60;

    /** 담당자가 사건 상세 API로 읽은 `lateBySec`. 응답이 계약대로 값 또는 `null`인지까지 봅니다. */
    async function detailLateBySec(userId: string, incidentId: string) {
      const token = issueAccessToken({ userId, role: "CARE_WORKER" }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;
      const res = await detailApp.inject({ method: "GET", url: `/api/v1/incidents/${incidentId}`, headers: { authorization: `Bearer ${token}` } });
      expect(res.statusCode, res.body).toBe(200);
      return res.json().data.lateBySec as number | null;
    }

    it("제때 온 기록으로 만든 사건의 상세 응답 lateBySec는 null이고, 늦게 도착한 기록은 값이 있다", async () => {
      const onTime = await world();
      const onTimeRes = await post(onTime.deviceA, fallEvent({ lateSec: 2 }));
      expect(onTimeRes.statusCode).toBe(201);
      expect(await detailLateBySec(onTime.first, onTimeRes.json().data.incidentId)).toBeNull();

      const late = await world();
      const lateRes = await post(late.deviceA, fallEvent({ lateSec: staleSec + 60 }));
      expect(lateRes.statusCode).toBe(201);
      expect(await detailLateBySec(late.first, lateRes.json().data.incidentId)).toBe(staleSec + 60);
    });

    it("늦은 기록의 기준(alert.stale_message_min) 바로 안쪽은 제때 온 기록이라 lateBySec가 null이고, 넘기면 값이 있다", async () => {
      const edge = await world();
      const edgeRes = await post(edge.deviceA, fallEvent({ lateSec: staleSec }));
      expect(edgeRes.statusCode).toBe(201);
      expect(await detailLateBySec(edge.first, edgeRes.json().data.incidentId)).toBeNull();

      const over = await world();
      const overRes = await post(over.deviceA, fallEvent({ lateSec: staleSec + 1 }));
      expect(await detailLateBySec(over.first, overRes.json().data.incidentId)).toBe(staleSec + 1);
    });

    it("감지·보낸 시각이 11분 차이면 늦은 기록 사건 행이 생기고, 1·2차에게 늦은 기록 알림만 가며 1차 단계 알림은 아직 없다", async () => {
      const w = await world();
      const res = await post(w.deviceA, fallEvent({ lateSec: staleSec + 60 }));
      expect(res.statusCode).toBe(201);
      const [incident] = await incidentsOf(w.recipientId);
      expect(incident).toMatchObject({ status: "NOTIFYING_1ST", timerPhase: "RECHECK", lateBySec: staleSec + 60, currentStep: null, stepEnteredAt: null });
      expect(incident!.timerDueAt!.getTime() - incident!.receivedAt.getTime()).toBe(config.alert.recheck_sec * 1000);
      const notes = await notificationsOf(incident!.id);
      expect(notes.map((n) => [n.userId, n.type, n.step]).sort()).toEqual(
        [
          [w.first, "INCIDENT_LATE_RECORD", null],
          [w.second, "INCIDENT_LATE_RECORD", null],
        ].sort(),
      );
      expect(notes[0]!.title).toBe(`[늦게 도착한 낙상 기록] ${RECIPIENT_NAME} 님`);
      const out = await outboxOf(incident!.id);
      // 늦은 기록은 재확인 뒤(#105)에 1단계를 시작하므로 확인 타이머가 없고, 같은 트랜잭션에 재확인 요청 번호와 재확인 타이머(`step` 1)가 들어간다
      expect(incident!.recheckRequestId).not.toBeNull();
      expect(incident!.recheckStartedAt!.getTime()).toBe(incident!.receivedAt.getTime());
      const pushes = out.filter((o) => o.messageType === "PUSH_SEND");
      expect(pushes.map((o) => (o.envelope as { payload: { target: string; step: number | null } }).payload)).toEqual([
        expect.objectContaining({ target: "ASSIGNEE", step: null }),
        expect.objectContaining({ target: "ASSIGNEE", step: null }),
      ]);
      const timers = out.filter((o) => o.messageType === "ESCALATION_TIMER");
      expect(timers.map((o) => [(o.envelope as { idempotencyKey: string }).idempotencyKey, (o.envelope as { payload: object }).payload, o.delaySec])).toEqual([
        [
          `ESCALATION_TIMER:${incident!.id}:1:RECHECK`,
          { step: 1, phase: "RECHECK", seq: 0, dueAt: incident!.timerDueAt!.toISOString() },
          config.alert.recheck_sec,
        ],
      ]);
      const events = await db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, incident!.id));
      expect(events).toMatchObject([{ kind: "LATE_RECORD", detail: { lateBySec: staleSec + 60 } }]);
    });

    it("늦은 기록 사건이 재확인을 기다리는 동안 제때 온 낙상은 그 사건으로 1차부터 시작한다", async () => {
      const w = await world();
      const late = await post(w.deviceA, fallEvent({ lateSec: staleSec + 60 }));
      const id = late.json().data.incidentId as string;
      const fresh = fallEvent();
      const res = await post(w.deviceB, fresh);
      expect(res.statusCode).toBe(201);
      expect(res.json().data).toEqual({ incidentId: id, merged: true, incidentMode: true });
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);

      const [incident] = await incidentsOf(w.recipientId);
      expect(incident).toMatchObject({ status: "NOTIFYING_1ST", currentStep: 1, timerPhase: "READ", lateBySec: staleSec + 60 });
      expect(incident!.timerDueAt!.getTime() - incident!.stepEnteredAt!.getTime()).toBe(config.alert.read_timeout_sec * 1000);
      const notes = await notificationsOf(id);
      expect(notes.map((n) => [n.userId, n.type, n.step]).sort()).toEqual(
        [
          [w.first, "INCIDENT_LATE_RECORD", null],
          [w.second, "INCIDENT_LATE_RECORD", null],
          [w.first, "INCIDENT_STEP", 1],
          [w.guardian, "INCIDENT_GUARDIAN", null],
        ].sort(),
      );
      const kinds = (await db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, id))).map((e) => e.kind).sort();
      expect(kinds).toEqual(["LATE_RECORD", "STEP_CHANGED"]);
      // 1단계를 시작한 트랜잭션에 확인 타이머가 들어갔다(#103)
      // 재확인을 기다리지 않게 됐으므로 요청 번호를 비워, 정상 체인 중의 좌표를 재확인 좌표로 검사하지 않습니다(#105 독립 검토 3번).
      expect(incident).toMatchObject({ recheckRequestId: null, recheckLastSeq: null });
      // 늦은 기록 때 건 재확인 타이머는 다음 동작이 바뀌어 지난 타이머가 됩니다(워커가 버림).
      const timers = (await outboxOf(id)).filter((o) => o.messageType === "ESCALATION_TIMER");
      expect(timers.map((o) => (o.envelope as { payload: { phase: string } }).payload.phase)).toEqual(["RECHECK", "READ"]);
      expect(timers.map((o) => (o.envelope as { payload: object }).payload)[1]).toEqual({ step: 1, phase: "READ", seq: 0, dueAt: incident!.timerDueAt!.toISOString() });
      // 좌표는 제때 온 기록의 것
      const [clip] = await db.select().from(incidentClips).where(eq(incidentClips.incidentId, id));
      expect(clip!.startAt.toISOString()).toBe(fresh.payload.clip.startAt);

      // 이미 1차가 시작된 뒤 온 낙상은 알림을 더 만들지 않는다
      await post(w.deviceA, fallEvent());
      expect(await notificationsOf(id)).toHaveLength(4);
    });

    it("늦은 기록 사건이 재확인을 기다리는 동안 온 다른 늦은 기록은 1차를 시작하지 않는다", async () => {
      const w = await world();
      const id = (await post(w.deviceA, fallEvent({ lateSec: staleSec + 300 }))).json().data.incidentId as string;
      await post(w.deviceB, fallEvent({ lateSec: staleSec + 60 }));
      const [incident] = await incidentsOf(w.recipientId);
      expect(incident).toMatchObject({ id, timerPhase: "RECHECK", currentStep: null });
      expect((await notificationsOf(id)).map((n) => n.type)).toEqual(["INCIDENT_LATE_RECORD", "INCIDENT_LATE_RECORD"]);
    });

    it("쌓여 있던 낙상 이벤트 3건이 한꺼번에 오면 가장 최근 1건만 사건이 되고 좌표는 가장 최근 기록의 것이다", async () => {
      const w = await world();
      const late = staleSec + 120;
      const e1 = fallEvent({ lateSec: late + 300 });
      const e2 = fallEvent({ lateSec: late + 200 });
      const e3 = fallEvent({ lateSec: late + 100 }); // 가장 최근
      const results = [];
      for (const e of [e2, e3, e1]) {
        results.push(await post(w.deviceA, e));
      }
      expect(results.map((r) => r.statusCode)).toEqual([201, 201, 201]);
      expect(results.map((r) => r.json().data.merged)).toEqual([false, true, true]);
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
      const [incident] = await incidentsOf(w.recipientId);
      const clips = await db.select().from(incidentClips).where(eq(incidentClips.incidentId, incident!.id));
      expect(clips).toHaveLength(1);
      expect(clips[0]!.startAt.toISOString()).toBe(e3.payload.clip.startAt);
      expect(await db.select().from(incidentDevices).where(eq(incidentDevices.incidentId, incident!.id))).toHaveLength(3);
    });

    it("25시간 지난 이벤트는 409 EVENT_TOO_OLD와 보안 이벤트가 남고, 기기 경고와 운영 알림이 간다", async () => {
      const w = await world();
      const event = fallEvent({ lateSec: EVENT_TOO_OLD_SEC + 3600 });
      const res = await post(w.deviceA, event);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("EVENT_TOO_OLD");
      expect(await incidentsOf(w.recipientId)).toHaveLength(0);
      const audit = await db
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.action, "DEVICE_EVENT_TOO_OLD"), eq(auditLogs.targetId, w.deviceA.id)));
      expect(audit).toMatchObject([
        { actorType: "DEVICE", actorId: w.deviceA.id, targetType: "DEVICE", detail: { securityEvent: true, eventId: event.eventId, appVersion: "1.0.0", configVersion: "v-current" } },
      ]);
      const [device] = await db.select().from(devices).where(eq(devices.id, w.deviceA.id));
      expect(device!.warnings).toHaveProperty("FALL_EVENT_REJECTED");
      expect(opsAlerts).toEqual([expect.objectContaining({ kind: "FALL_RECORD_REJECTED", subjectId: w.deviceA.id, reason: "EVENT_TOO_OLD" })]);
      // 같은 기록을 다시 보내도 보안 이벤트는 한 줄
      await post(w.deviceA, event);
      expect(
        await db
          .select()
          .from(auditLogs)
          .where(and(eq(auditLogs.action, "DEVICE_EVENT_TOO_OLD"), eq(auditLogs.targetId, w.deviceA.id))),
      ).toHaveLength(1);
    });
  });

  describe("서버 최종 확인 (MISMATCH)", () => {
    it("점수와 특징값이 맞지 않으면 사건은 만들되 MISMATCH와 보안 이벤트가 남는다", async () => {
      const w = await world();
      const event = fallEvent({ score: 100, features: { hipDropSpeed: 0, boxRatioFlipped: false, stillSec: 0 } });
      const res = await post(w.deviceA, event);
      expect(res.statusCode).toBe(201);
      const [incident] = await incidentsOf(w.recipientId);
      expect(incident).toMatchObject({ verification: "MISMATCH", status: "NOTIFYING_1ST" });
      const audit = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "DEVICE_EVENT_MISMATCH"), eq(auditLogs.targetId, w.deviceA.id)));
      expect(audit).toMatchObject([
        {
          actorType: "DEVICE",
          detail: { securityEvent: true, eventId: event.eventId, incidentId: incident!.id, reasons: ["SCORE_BELOW_THRESHOLD"], appVersion: "1.0.0", configVersion: "v-current" },
        },
      ]);
      expect(opsAlerts).toEqual([]);
    });

    it("직전 버전 설정으로 계산한 이벤트는 MISMATCH가 아니고, 보관에 없는 버전은 MISMATCH와 설정 오래됨이 남는다", async () => {
      versions.set("v-previous", { ...fall, score_threshold: fall.weight_hip_drop });
      const onlyHipDrop = { torsoAngleChangeDeg: 0, boxRatioFlipped: false, stillSec: 0 };
      const w1 = await world();
      await post(w1.deviceA, fallEvent({ score: fall.weight_hip_drop, features: onlyHipDrop, configVersion: "v-previous" }));
      expect((await incidentsOf(w1.recipientId))[0]!.verification).toBe("OK");

      const w2 = await world();
      await post(w2.deviceA, fallEvent({ configVersion: "v-unknown" }));
      expect((await incidentsOf(w2.recipientId))[0]!.verification).toBe("MISMATCH");
      const [device] = await db.select().from(devices).where(eq(devices.id, w2.deviceA.id));
      expect(device!.warnings).toHaveProperty("CONFIG_STALE");
    });

    it("같은 기기에서 MISMATCH가 연속 2건이면 운영 알림(기기 번호만)이 간다", async () => {
      const w = await world();
      const bad = () => fallEvent({ score: 100, features: { hipDropSpeed: 0, boxRatioFlipped: false, stillSec: 0 } });
      await post(w.deviceA, bad());
      await post(w.deviceA, fallEvent()); // 정상 1건이 끼면 연속이 끊긴다
      await post(w.deviceA, bad());
      expect(opsAlerts).toEqual([]);
      await post(w.deviceA, bad());
      // 같은 기기의 세 번째 보안 이벤트라 몰림 알림(#406)도 함께 갑니다. 여기서는 연속 불일치 알림만 봅니다.
      expect(opsAlerts.filter((a) => a.kind !== "DEVICE_SECURITY_EVENT_BURST")).toEqual([expect.objectContaining({ kind: "SCORE_MISMATCH_REPEATED", subjectId: w.deviceA.id })]);
      expect(JSON.stringify(opsAlerts)).not.toContain(RECIPIENT_NAME);
    });
  });

  describe("기기 보안 이벤트 보강 (#406, 보안 확인 12/9 #308 S6 나·S8 덧붙임)", () => {
    const tooOld = () => fallEvent({ lateSec: EVENT_TOO_OLD_SEC + 3600 });
    const bursts = () => opsAlerts.filter((a) => a.kind === "DEVICE_SECURITY_EVENT_BURST");

    it(`같은 기기에서 ${config.security.device_event_burst_window_min}분 안에 보안 이벤트가 ${config.security.device_event_burst_count}번이면 몰림 알림이 한 번 가고, 그보다 적으면 가지 않는다`, async () => {
      const threshold = config.security.device_event_burst_count;
      const w = await world();
      for (let i = 1; i < threshold; i += 1) {
        expect((await post(w.deviceA, tooOld())).statusCode).toBe(409);
      }
      expect(bursts()).toEqual([]);
      // 다른 기기의 보안 이벤트는 따로 센다
      expect((await post(w.deviceB, tooOld())).statusCode).toBe(409);
      expect(bursts()).toEqual([]);

      expect((await post(w.deviceA, tooOld())).statusCode).toBe(409);
      expect(bursts()).toEqual([
        { kind: "DEVICE_SECURITY_EVENT_BURST", subjectId: w.deviceA.id, reason: `SECURITY_EVENTS_${threshold}`, discriminator: expect.stringMatching(/^W\d+$/), traceId: expect.any(String) },
      ]);
      // 같은 창 안의 다음 보안 이벤트는 같은 중복 방지 키라 실제로는 한 번만 갑니다(운영 알림 함수의 중복 방지).
      expect((await post(w.deviceA, tooOld())).statusCode).toBe(409);
      expect(bursts()).toHaveLength(2);
      const quietLogger = createLogger({ service: "test", write: () => undefined });
      const transport = new FakeOpsAlertTransport(quietLogger);
      const realSend = createOpsAlerter({ transport, dedupe: createMemoryDedupe(), logger: quietLogger, policy: { attempts: 1, delaysSec: [], timeoutSec: 1 } });
      for (const alert of bursts()) {
        await realSend(alert);
      }
      expect(transport.sent).toHaveLength(1);
      // 알림 내용에는 기기 번호와 건수(사유)만 있습니다.
      const body = JSON.stringify(transport.sent);
      expect(body).toContain(w.deviceA.id);
      expect(body).toContain(`SECURITY_EVENTS_${threshold}`);
      expect(body).not.toContain(RECIPIENT_NAME);
      expect(body).not.toContain(w.recipientId);
    });

    it("서버 현재 설정 버전과 다른 버전의 MISMATCH는 사유에 CONFIG_STALE이 더해지고 보류 대상(MISMATCH)은 그대로다. 같은 버전이거나 OK면 더하지 않는다", async () => {
      const bad = { score: 100, features: { hipDropSpeed: 0, boxRatioFlipped: false, stillSec: 0 } };
      currentVersion = "v-new";
      versions.set("v-new", fall);

      const stale = await world();
      const staleEvent = fallEvent({ ...bad, configVersion: "v-current" });
      expect((await post(stale.deviceA, staleEvent)).statusCode).toBe(201);
      const [staleIncident] = await incidentsOf(stale.recipientId);
      expect(staleIncident).toMatchObject({ verification: "MISMATCH", configVersion: "v-current" });
      const [staleAudit] = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "DEVICE_EVENT_MISMATCH"), eq(auditLogs.targetId, stale.deviceA.id)));
      expect(staleAudit!.detail).toMatchObject({ reasons: ["SCORE_BELOW_THRESHOLD", "CONFIG_STALE"], configVersion: "v-current", appVersion: "1.0.0" });

      const same = await world();
      await post(same.deviceA, fallEvent({ ...bad, configVersion: "v-new" }));
      const [sameAudit] = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "DEVICE_EVENT_MISMATCH"), eq(auditLogs.targetId, same.deviceA.id)));
      expect(sameAudit!.detail).toMatchObject({ reasons: ["SCORE_BELOW_THRESHOLD"] });

      // 옛 버전으로 계산해 OK인 기록은 표시하지 않습니다(#406 범위 밖).
      const okOld = await world();
      await post(okOld.deviceA, fallEvent({ configVersion: "v-current" }));
      expect((await incidentsOf(okOld.recipientId))[0]!.verification).toBe("OK");
      expect(await db.select().from(auditLogs).where(eq(auditLogs.targetId, okOld.deviceA.id))).toEqual([]);

      // 보관에 없는 버전도 서버 현재 버전과 다르므로 함께 남습니다.
      const unknown = await world();
      await post(unknown.deviceA, fallEvent({ configVersion: "v-unknown" }));
      const [unknownAudit] = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "DEVICE_EVENT_MISMATCH"), eq(auditLogs.targetId, unknown.deviceA.id)));
      expect(unknownAudit!.detail).toMatchObject({ reasons: ["CONFIG_VERSION_UNKNOWN", "CONFIG_STALE"] });
    });

    it("서버 현재 설정 버전을 요청 때 비동기로 읽어 견주고, 읽지 못하면 CONFIG_STALE만 빼고 낙상 접수는 그대로 한다", async () => {
      const bad = { score: 100, features: { hipDropSpeed: 0, boxRatioFlipped: false, stillSec: 0 } };
      versions.set("v-new", fall);
      readCurrentVersion = async () => "v-new";
      const stale = await world();
      expect((await post(stale.deviceA, fallEvent({ ...bad, configVersion: "v-current" }))).statusCode).toBe(201);
      const [staleAudit] = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "DEVICE_EVENT_MISMATCH"), eq(auditLogs.targetId, stale.deviceA.id)));
      expect(staleAudit!.detail).toMatchObject({ reasons: ["SCORE_BELOW_THRESHOLD", "CONFIG_STALE"] });

      readCurrentVersion = async () => {
        throw new Error("db down");
      };
      const failed = await world();
      expect((await post(failed.deviceA, fallEvent({ ...bad, configVersion: "v-current" }))).statusCode).toBe(201);
      expect((await incidentsOf(failed.recipientId))[0]).toMatchObject({ verification: "MISMATCH" });
      const [failedAudit] = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "DEVICE_EVENT_MISMATCH"), eq(auditLogs.targetId, failed.deviceA.id)));
      expect(failedAudit!.detail).toMatchObject({ reasons: ["SCORE_BELOW_THRESHOLD"] });
      expect(logLines.some((line) => line.includes("서버 현재 설정 버전을 읽지 못함"))).toBe(true);
    });

    it("전화번호 모양의 설정 버전이 와도 감사 로그 저장이 막히지 않고 버전 칸만 null이다", async () => {
      const w = await world();
      const res = await post(w.deviceA, fallEvent({ configVersion: "010-1234-5678" }));
      expect(res.statusCode).toBe(201);
      const [audit] = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "DEVICE_EVENT_MISMATCH"), eq(auditLogs.targetId, w.deviceA.id)));
      expect(audit!.detail).toMatchObject({ reasons: ["CONFIG_VERSION_UNKNOWN"], configVersion: null, appVersion: "1.0.0" });
    });
  });

  describe("전화번호 모양으로 보이는 이벤트 번호 (감사 로그·사건 이력의 개인정보 검사, #81)", () => {
    // 숫자 사이에 a~f가 낀 UUID입니다. 검사식이 영문자를 보지 않던 때에는 `081-0206141` 같은 부분이 전화번호로 걸려 500이 났습니다.
    // `incidents.source_event_id`가 유일해서 시험마다 다른 값을 씁니다.
    const PHONE_LIKE_EVENT_IDS = ["8d2f80a9-b3f5-439a-b081-0206141d6724", "13c6a721-72ff-472c-ace7-b018268503c5", "95d10075-b09a-498a-947e-0f0178322996"] as const;
    const staleSec = config.alert.stale_message_min * 60;

    it("MISMATCH 낙상도 사건이 생기고 보안 이벤트가 남는다", async () => {
      const w = await world();
      const res = await post(w.deviceA, fallEvent({ eventId: PHONE_LIKE_EVENT_IDS[0], score: 100, features: { hipDropSpeed: 0, boxRatioFlipped: false, stillSec: 0 } }));
      expect(res.statusCode).toBe(201);
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
      const audit = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "DEVICE_EVENT_MISMATCH"), eq(auditLogs.targetId, w.deviceA.id)));
      expect(audit).toMatchObject([{ detail: { eventId: PHONE_LIKE_EVENT_IDS[0] } }]);
    });

    it("늦은 기록은 사건 이력이 남고, 25시간 지난 기록은 409와 보안 이벤트가 남는다", async () => {
      const late = await world();
      expect((await post(late.deviceA, fallEvent({ eventId: PHONE_LIKE_EVENT_IDS[1], lateSec: staleSec + 60 }))).statusCode).toBe(201);
      const [incident] = await incidentsOf(late.recipientId);
      const events = await db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, incident!.id));
      expect(events).toMatchObject([{ kind: "LATE_RECORD", detail: { eventId: PHONE_LIKE_EVENT_IDS[1] } }]);

      const old = await world();
      const res = await post(old.deviceA, fallEvent({ eventId: PHONE_LIKE_EVENT_IDS[2], lateSec: EVENT_TOO_OLD_SEC + 3600 }));
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("EVENT_TOO_OLD");
      const audit = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "DEVICE_EVENT_TOO_OLD"), eq(auditLogs.targetId, old.deviceA.id)));
      expect(audit).toMatchObject([{ detail: { securityEvent: true, eventId: PHONE_LIKE_EVENT_IDS[2] } }]);
    });
  });

  describe("거부", () => {
    it("폐기된 토큰은 401 DEVICE_TOKEN_REVOKED, 서명이 틀린 토큰은 401이고 사건이 생기지 않는다", async () => {
      const w = await world();
      await pool.query(`UPDATE devices SET status = 'REVOKED', revoked_at = now() WHERE id = $1`, [w.deviceA.id]);
      const revoked = await post(w.deviceA, fallEvent());
      expect(revoked.statusCode).toBe(401);
      expect(revoked.json().error.code).toBe("DEVICE_TOKEN_REVOKED");
      const forged = await post({ id: w.deviceB.id, token: signDeviceToken({ deviceId: w.deviceB.id, tokenId: "x" }, SECRET) }, fallEvent());
      expect(forged.statusCode).toBe(401);
      expect(forged.json().error.code).toBe("AUTH_TOKEN_INVALID");
      const otherDevice = await post({ id: w.deviceB.id, token: w.deviceA.token }, fallEvent());
      expect(otherDevice.statusCode).toBe(401);
      const none = await app.inject({ method: "POST", url: `/api/v1/devices/${w.deviceB.id}/events`, payload: fallEvent() });
      expect(none.statusCode).toBe(401);
      expect(await incidentsOf(w.recipientId)).toHaveLength(0);
    });

    it("INACTIVE 대상자 기기의 이벤트는 409 RECIPIENT_NOT_ACTIVE이고 사건이 없으며 기기 경고가 남는다", async () => {
      const w = await world({ status: "INACTIVE" });
      const res = await post(w.deviceA, { not: "even valid" }); // 대상자 검사가 형식 검사보다 먼저
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("RECIPIENT_NOT_ACTIVE");
      const ok = await post(w.deviceA, fallEvent());
      expect(ok.json().error.code).toBe("RECIPIENT_NOT_ACTIVE");
      expect(await incidentsOf(w.recipientId)).toHaveLength(0);
      const [device] = await db.select().from(devices).where(eq(devices.id, w.deviceA.id));
      expect(device!.warnings).toHaveProperty("FALL_EVENT_REJECTED");
      expect(opsAlerts.map((a) => a.reason)).toContain("RECIPIENT_NOT_ACTIVE");
    });

    it("형식이 틀리면 400 VALIDATION_FAILED이고 낙상 기록 거부로 남는다", async () => {
      const w = await world();
      const event = fallEvent();
      const res = await post(w.deviceA, { ...event, payload: { ...event.payload, score: "high" } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_FAILED");
      expect(JSON.stringify(res.json().error.details)).toContain("payload.score");
      expect(opsAlerts).toEqual([expect.objectContaining({ kind: "FALL_RECORD_REJECTED", reason: "VALIDATION_FAILED" })]);
    });
  });

  describe("활동 요약 ACTIVITY_BATCH (#380)", () => {
    const HOUR_MS = 60 * 60 * 1000;
    /** 지금 시각 바로 앞의 끝난 1시간보다 한 시간 앞(정각). 서버의 시각 검사를 지납니다. */
    const hourAgo = (hours: number) => new Date((Math.floor(Date.now() / HOUR_MS) - hours) * HOUR_MS).toISOString();
    const HOUR_START = hourAgo(2);
    const bucket = (i: number) => ({ standingSec: i % 2 === 0 ? 30 : 0, sittingSec: 20, lyingSec: 0, absentSec: i % 2 === 0 ? 10 : 40, activityIndex: 0.25 });
    function activityBatch(options: { eventId?: string; hourStart?: string; extraBucket?: object; extraPayload?: object } = {}) {
      const now = new Date().toISOString();
      return {
        eventId: options.eventId ?? randomUUID(),
        type: "ACTIVITY_BATCH",
        occurredAt: now,
        sentAt: now,
        configVersion: "v-current",
        payload: {
          hourStart: options.hourStart ?? HOUR_START,
          buckets: Array.from({ length: 60 }, (_, i) => ({ ...bucket(i), ...options.extraBucket })),
          cancelledFallCandidates: 2,
          ...options.extraPayload,
        },
      };
    }
    const batchesOf = (deviceId: string) => db.select().from(schema.activityBatches).where(eq(schema.activityBatches.deviceId, deviceId));

    it("한 행으로 저장되고 201이 온다", async () => {
      const w = await world();
      const res = await post(w.deviceA, activityBatch());
      expect(res.statusCode).toBe(201);
      expect(res.json().meta.serverTime).toBeTruthy();
      const rows = await batchesOf(w.deviceA.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.recipientId).toBe(w.recipientId);
      expect(rows[0]!.hourStart.toISOString()).toBe(HOUR_START);
      expect(rows[0]!.cancelledFallCandidates).toBe(2);
      expect(rows[0]!.buckets).toEqual(Array.from({ length: 60 }, (_, i) => bucket(i)));
    });

    it("같은 묶음을 두 번 보내도 한 행이고 두 번 다 성공이다(다른 eventId로 다시 보내도 같음)", async () => {
      const w = await world();
      const event = activityBatch();
      const first = await post(w.deviceA, event);
      const again = await post(w.deviceA, event);
      const resent = await post(w.deviceA, activityBatch());
      expect([first.statusCode, again.statusCode, resent.statusCode]).toEqual([201, 200, 200]);
      expect(await batchesOf(w.deviceA.id)).toHaveLength(1);
    });

    it("같은 시각이라도 다른 기기의 묶음은 따로 남는다", async () => {
      const w = await world();
      expect((await post(w.deviceA, activityBatch())).statusCode).toBe(201);
      expect((await post(w.deviceB, activityBatch())).statusCode).toBe(201);
      expect(await batchesOf(w.deviceA.id)).toHaveLength(1);
      expect(await batchesOf(w.deviceB.id)).toHaveLength(1);
    });

    it("관절 좌표·영상 같은 형식 밖 필드는 저장하지 않는다", async () => {
      const w = await world();
      const res = await post(
        w.deviceA,
        activityBatch({ extraBucket: { lm: [[0.1, 0.2, 0.3, 0.9]] }, extraPayload: { frames: [{ t: 0, lm: [] }], videoUrl: "https://example.invalid/v.mp4" } }),
      );
      expect(res.statusCode).toBe(201);
      const [row] = await batchesOf(w.deviceA.id);
      const stored = JSON.stringify(row!.buckets);
      expect(stored).not.toContain("lm");
      expect(stored).not.toContain("frames");
      expect(stored).not.toContain("videoUrl");
      expect(Object.keys((row!.buckets as object[])[0]!).sort()).toEqual(["absentSec", "activityIndex", "lyingSec", "sittingSec", "standingSec"]);
    });

    describe("값 범위와 시각 검사 (#386 검토 1): 400이고 저장하지 않는다", () => {
      const cases: Array<{ name: string; reason: string; build: () => ReturnType<typeof activityBatch> }> = [
        { name: "1분 칸의 네 초 합이 60을 넘음", reason: "SECONDS_OVER_MINUTE", build: () => withBucket(7, { standingSec: 100000 }) },
        { name: "합이 61초", reason: "SECONDS_OVER_MINUTE", build: () => withBucket(0, { standingSec: 30, sittingSec: 20, lyingSec: 0, absentSec: 11 }) },
        { name: "활동량 지수가 1을 넘음", reason: "OUT_OF_RANGE", build: () => withBucket(3, { activityIndex: 1.5 }) },
        { name: "hourStart가 정각이 아님", reason: "NOT_ON_THE_HOUR", build: () => activityBatch({ hourStart: new Date(Date.parse(hourAgo(2)) + 30 * 60 * 1000).toISOString() }) },
        { name: "아직 시작하지 않은 다음 1시간", reason: "IN_FUTURE", build: () => activityBatch({ hourStart: hourAgo(-1) }) },
        { name: "먼 미래", reason: "IN_FUTURE", build: () => activityBatch({ hourStart: hourAgo(-48) }) },
        { name: "끝난 지 24시간이 넘음", reason: "TOO_OLD", build: () => activityBatch({ hourStart: hourAgo(27) }) },
      ];
      function withBucket(index: number, values: object) {
        const event = activityBatch();
        event.payload.buckets[index] = { ...event.payload.buckets[index]!, ...values };
        return event;
      }

      it.each(cases)("$name → $reason", async ({ build, reason }) => {
        const w = await world();
        const res = await post(w.deviceA, build());
        expect(res.statusCode).toBe(400);
        expect(res.json().error.code).toBe("VALIDATION_FAILED");
        expect(JSON.stringify(res.json().error.details)).toContain(reason);
        expect(await batchesOf(w.deviceA.id)).toHaveLength(0);
      });

      it("경계 값은 받는다: 합이 꼭 60초, 지수 1, 끝난 지 24시간 안", async () => {
        const w = await world();
        const event = withBucket(0, { standingSec: 15, sittingSec: 15, lyingSec: 15, absentSec: 15, activityIndex: 1 });
        expect((await post(w.deviceA, event)).statusCode).toBe(201);
        expect((await post(w.deviceA, activityBatch({ hourStart: hourAgo(24) }))).statusCode).toBe(201);
        expect((await post(w.deviceA, activityBatch({ hourStart: hourAgo(1) }))).statusCode).toBe(201);
      });
    });

    it("칸이 60개가 아니면 400이고 저장하지 않는다", async () => {
      const w = await world();
      const event = activityBatch();
      const res = await post(w.deviceA, { ...event, payload: { ...event.payload, buckets: event.payload.buckets.slice(0, 59) } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_FAILED");
      expect(await batchesOf(w.deviceA.id)).toHaveLength(0);
    });
  });

  describe("섀도 낙상 모델 점수 저장 (#604, F-DET-02, 부록 B 319번)", () => {
    const SHADOW = { version: "3f9c0a1b7d2e", score: 0.87 };
    const withShadow = (event: ReturnType<typeof fallEvent>, shadowModel: unknown) => ({ ...event, payload: { ...event.payload, shadowModel } });
    const camerasOfEvent = (eventId: string) => db.select().from(incidentDevices).where(eq(incidentDevices.eventId, eventId));

    it("새 사건을 만든 이벤트와 병합된 이벤트 모두 그 감지 이벤트의 incident_devices.shadow_model에 version·score가 그대로 남는다", async () => {
      const w = await world();
      const a = withShadow(fallEvent(), SHADOW);
      const resA = await post(w.deviceA, a);
      expect(resA.statusCode).toBe(201);
      expect(resA.json().data.merged).toBe(false);
      const b = withShadow(fallEvent(), { version: "a1b2c3d4e5f6", score: 0.12 });
      const resB = await post(w.deviceB, b);
      expect(resB.json().data).toEqual({ incidentId: resA.json().data.incidentId, merged: true, incidentMode: true });

      expect((await camerasOfEvent(a.eventId)).map((c) => c.shadowModel)).toEqual([SHADOW]);
      expect((await camerasOfEvent(b.eventId)).map((c) => c.shadowModel)).toEqual([{ version: "a1b2c3d4e5f6", score: 0.12 }]);
    });

    it("version·score가 null인 값(모델 없음·점수 못 냄)도 그대로 남는다", async () => {
      const w = await world();
      const noScore = withShadow(fallEvent(), { version: "3f9c0a1b7d2e", score: null });
      await post(w.deviceA, noScore);
      const noModel = withShadow(fallEvent(), { version: null, score: null });
      await post(w.deviceB, noModel);
      expect((await camerasOfEvent(noScore.eventId))[0]!.shadowModel).toEqual({ version: "3f9c0a1b7d2e", score: null });
      expect((await camerasOfEvent(noModel.eventId))[0]!.shadowModel).toEqual({ version: null, score: null });
    });

    it("형식 밖 키는 저장하지 않고 version·score만 남긴다", async () => {
      const w = await world();
      const event = withShadow(fallEvent(), { ...SHADOW, raw: [0.1, 0.2], note: "x" });
      await post(w.deviceA, event);
      expect((await camerasOfEvent(event.eventId))[0]!.shadowModel).toEqual(SHADOW);
    });

    it("보내지 않은 이벤트와 형식이 어긋난 shadowModel은 null로 남고, 이벤트는 400 없이 201로 받는다", async () => {
      const w = await world();
      const plain = fallEvent();
      const resPlain = await post(w.deviceA, plain);
      expect(resPlain.statusCode).toBe(201);
      expect((await camerasOfEvent(plain.eventId))[0]!.shadowModel).toBeNull();

      for (const bad of [{ version: "3f9c0a1b7d2e", score: 1.2 }, { score: 0.5 }, { version: "", score: 0.5 }, "0.87", null, 0.87]) {
        const event = withShadow(fallEvent(), bad);
        const res = await post(w.deviceB, event);
        expect(res.statusCode).toBe(201);
        expect((await camerasOfEvent(event.eventId))[0]!.shadowModel).toBeNull();
      }
      expect(opsAlerts.filter((o) => o.kind === "FALL_RECORD_REJECTED")).toEqual([]);
    });

    it("누움 이벤트는 shadowModel을 실어 보내도 카메라 행의 shadow_model은 비어 있다(섀도 모델은 낙상 전용, #174)", async () => {
      const w = await world();
      const event = fallEvent();
      const eventId = randomUUID();
      const res = await post(w.deviceA, {
        eventId,
        type: "LYING_DETECTED",
        occurredAt: event.occurredAt,
        sentAt: event.sentAt,
        configVersion: "v-current",
        payload: { rule: "FLOOR", lyingSince: event.occurredAt, stillSec: 600, clip: event.payload.clip, shadowModel: SHADOW },
      });
      expect(res.statusCode).toBe(201);
      expect(await camerasOfEvent(eventId)).toEqual([expect.objectContaining({ eventType: "LYING_DETECTED", shadowModel: null })]);
    });

    describe("바뀌지 않음: shadowModel이 있든 없든 판정·사건·체인이 같다", () => {
      /** 시각·ID처럼 매번 다른 값을 뺀, 비교할 사건 결과 */
      async function outcome(recipientId: string) {
        const [incident] = await incidentsOf(recipientId);
        const notes = await notificationsOf(incident!.id);
        const out = await outboxOf(incident!.id);
        const audit = await db.select().from(auditLogs).where(eq(auditLogs.action, "DEVICE_EVENT_MISMATCH"));
        return {
          incidents: (await incidentsOf(recipientId)).length,
          incident: {
            type: incident!.type,
            status: incident!.status,
            escalationMode: incident!.escalationMode,
            currentStep: incident!.currentStep,
            timerPhase: incident!.timerPhase,
            timerAfterStepMs: incident!.timerDueAt!.getTime() - incident!.stepEnteredAt!.getTime(),
            score: incident!.score,
            features: incident!.features,
            verification: incident!.verification,
            lateBySec: incident!.lateBySec,
          },
          cameras: (await db.select().from(incidentDevices).where(eq(incidentDevices.incidentId, incident!.id))).length,
          notifications: notes.map((n) => [n.type, n.channel, n.step, n.status, n.title]).sort(),
          outbox: out.map((o) => [o.queue, o.messageType, o.delaySec]).sort(),
          mismatch: audit
            .filter((row) => (row.detail as { incidentId?: string }).incidentId === incident!.id)
            .map((row) => {
              const { reasons, recomputedScore, reportedScore } = row.detail as Record<string, unknown>;
              return { reasons, recomputedScore, reportedScore };
            }),
        };
      }

      /** 같은 이벤트를 두 대상자에게 하나는 shadowModel 없이, 하나는 그 값을 실어 보냅니다. */
      async function compare(run: (w: World, shadow: (event: ReturnType<typeof fallEvent>) => object) => Promise<void>, shadowModel: unknown) {
        const plain = await world();
        await run(plain, (event) => event);
        const shadowed = await world();
        await run(shadowed, (event) => withShadow(event, shadowModel));
        return { plain: await outcome(plain.recipientId), shadowed: await outcome(shadowed.recipientId) };
      }

      // 규칙 점수와 반대로 가는 섀도 점수(높은 점수 · 낮은 점수)와 형식이 어긋난 값을 모두 넣어 봅니다.
      for (const shadowModel of [{ version: "3f9c0a1b7d2e", score: 1 }, { version: "3f9c0a1b7d2e", score: 0 }, { version: null, score: null }, "bad"]) {
        it(`정상 낙상: 사건 생성·의심 점수·서버 확인·1차 알림·타이머가 같다 (shadowModel=${JSON.stringify(shadowModel)})`, async () => {
          const { plain, shadowed } = await compare(async (w, shadow) => {
            expect((await post(w.deviceA, shadow(fallEvent()))).statusCode).toBe(201);
          }, shadowModel);
          expect(shadowed).toEqual(plain);
          expect(plain.incident).toMatchObject({ status: "NOTIFYING_1ST", verification: "OK" });
        });

        it(`서버 재계산이 맞지 않는 낙상: MISMATCH와 재계산 점수가 같다 (shadowModel=${JSON.stringify(shadowModel)})`, async () => {
          const { plain, shadowed } = await compare(async (w, shadow) => {
            await post(w.deviceA, shadow(fallEvent({ score: 100, features: { hipDropSpeed: 0, boxRatioFlipped: false, stillSec: 0 } })));
          }, shadowModel);
          expect(shadowed).toEqual(plain);
          expect(plain.incident.verification).toBe("MISMATCH");
          expect(plain.mismatch).toHaveLength(1);
        });

        it(`병합: 두 번째 카메라가 같은 사건에 붙고 알림·아웃박스가 늘지 않는다 (shadowModel=${JSON.stringify(shadowModel)})`, async () => {
          const { plain, shadowed } = await compare(async (w, shadow) => {
            await post(w.deviceA, shadow(fallEvent()));
            expect((await post(w.deviceB, shadow(fallEvent()))).json().data.merged).toBe(true);
          }, shadowModel);
          expect(shadowed).toEqual(plain);
          expect(plain.cameras).toBe(2);
        });
      }
    });
  });

  describe("섀도 낙상 기록 전용 메시지 SHADOW_FALL_RECORD (#612)", () => {
    // 명세 03 F-DET-02 "규칙이 놓친 낙상의 기록 전용 메시지", 06장 3-1, 07장 4-3 `shadow_fall_records`. `[제안]`, 보안 확인 전.
    const SHADOW = { version: "3f9c0a1b7d2e", score: 0.71 };
    const iso = (ms: number) => new Date(ms).toISOString();

    /** `lateSec`: 보낸 때 − 기준을 넘은 때(감지 폰 시각끼리). */
    function shadowRecord(options: { eventId?: string; lateSec?: number; payload?: object; extra?: object } = {}) {
      const sentAt = Date.now();
      const exceededAt = sentAt - (options.lateSec ?? 1) * 1000;
      return {
        eventId: options.eventId ?? randomUUID(),
        type: "SHADOW_FALL_RECORD",
        occurredAt: iso(exceededAt),
        sentAt: iso(sentAt),
        configVersion: "2026-12-01.1",
        payload: options.payload ?? { exceededAt: iso(exceededAt), shadowModel: SHADOW },
        ...options.extra,
      };
    }

    const recordsOf = (eventId: string) => db.select().from(schema.shadowFallRecords).where(eq(schema.shadowFallRecords.eventId, eventId));
    const count = async (table: typeof incidents | typeof incidentDevices | typeof notifications | typeof outboxMessages | typeof auditLogs | typeof incidentEvents) =>
      (await db.select().from(table)).length;
    /** 기록 전용 메시지가 건드리면 안 되는 표의 행 수 */
    const untouched = async () => ({
      incidents: await count(incidents),
      incidentDevices: await count(incidentDevices),
      incidentEvents: await count(incidentEvents),
      notifications: await count(notifications),
      outbox: await count(outboxMessages),
      auditLogs: await count(auditLogs),
    });
    const warningsOf = async (deviceId: string) => (await db.select().from(devices).where(eq(devices.id, deviceId)))[0]!.warnings;

    it("201 { recorded: true }이고 07장 4-3의 칸이 그대로 한 줄 남는다", async () => {
      const w = await world();
      const record = shadowRecord({ lateSec: 3 });
      const res = await post(w.deviceA, record);
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.data).toEqual({ recorded: true });
      expect(Date.parse(body.meta.serverTime)).not.toBeNaN();

      const rows = await recordsOf(record.eventId);
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row).toMatchObject({
        eventId: record.eventId,
        deviceId: w.deviceA.id,
        recipientId: w.recipientId,
        modelVersion: SHADOW.version,
        score: SHADOW.score,
        configVersion: "2026-12-01.1",
      });
      expect(row.exceededAt.toISOString()).toBe((record.payload as { exceededAt: string }).exceededAt);
      expect(row.sentAt.toISOString()).toBe(record.sentAt);
      // 받은 시각은 서버(DB) 시각입니다.
      const [{ now }] = (await pool.query<{ now: Date }>("SELECT now() AS now")).rows as [{ now: Date }];
      expect(Math.abs(now.getTime() - row.receivedAt.getTime())).toBeLessThan(60_000);
    });

    it("같은 eventId를 다시 보내면 200과 처음 응답이고 행은 하나다", async () => {
      const w = await world();
      const record = shadowRecord();
      const first = await post(w.deviceA, record);
      const again = await post(w.deviceA, record);
      expect(first.statusCode).toBe(201);
      expect(again.statusCode).toBe(200);
      expect(again.json().data).toEqual(first.json().data);
      expect(await recordsOf(record.eventId)).toHaveLength(1);
    });

    it("점수·모델 버전·시각이 없거나 점수가 0~1 밖이면 400 VALIDATION_FAILED이고 행이 없으며 낙상 거부 처리를 하지 않는다", async () => {
      const w = await world();
      const exceededAt = iso(Date.now() - 1000);
      const bad = [
        { exceededAt },
        { exceededAt, shadowModel: { version: SHADOW.version } },
        { exceededAt, shadowModel: { version: SHADOW.version, score: null } },
        { exceededAt, shadowModel: { score: 0.7 } },
        { exceededAt, shadowModel: { version: null, score: 0.7 } },
        { exceededAt, shadowModel: { version: "", score: 0.7 } },
        { exceededAt, shadowModel: { version: SHADOW.version, score: 1.2 } },
        { exceededAt, shadowModel: { version: SHADOW.version, score: -0.1 } },
        { shadowModel: SHADOW },
      ];
      for (const payload of bad) {
        const record = shadowRecord({ payload });
        const res = await post(w.deviceA, record);
        expect(res.statusCode, JSON.stringify(payload)).toBe(400);
        expect(res.json().error.code).toBe("VALIDATION_FAILED");
        expect(await recordsOf(record.eventId)).toEqual([]);
      }
      expect(opsAlerts).toEqual([]);
      expect(await warningsOf(w.deviceA.id)).toEqual({});
    });

    it("클립·특징값·의심 점수가 실려 와도 저장하지 않는다: 표에 그 칸이 없고 행은 점수·시각·모델 버전만 담는다", async () => {
      const w = await world();
      const plain = fallEvent();
      const record = shadowRecord();
      const withExtras = {
        ...record,
        payload: { ...record.payload, clip: plain.payload.clip, features: plain.payload.features, score: 90, confirmedAt: plain.payload.confirmedAt },
      };
      const res = await post(w.deviceA, withExtras);
      expect(res.statusCode).toBe(201);
      const [row] = await recordsOf(record.eventId);
      expect(Object.keys(row!).sort()).toEqual(
        ["id", "createdAt", "updatedAt", "eventId", "deviceId", "recipientId", "exceededAt", "sentAt", "receivedAt", "modelVersion", "score", "configVersion"].sort(),
      );
      expect(row!.score).toBe(SHADOW.score);
      const { rows } = await pool.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'shadow_fall_records' ORDER BY column_name",
      );
      expect(rows.map((r) => r.column_name)).toEqual(
        ["config_version", "created_at", "device_id", "event_id", "exceeded_at", "id", "model_version", "received_at", "recipient_id", "score", "sent_at", "updated_at"],
      );
    });

    it("발생한 지 24시간이 넘으면 409 EVENT_TOO_OLD이고 보안 이벤트·기기 경고·운영 알림이 없으며 행이 없다", async () => {
      const w = await world();
      const before = await untouched();
      const record = shadowRecord({ lateSec: EVENT_TOO_OLD_SEC + 3600 });
      const res = await post(w.deviceA, record);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("EVENT_TOO_OLD");
      expect(await recordsOf(record.eventId)).toEqual([]);
      expect(await db.select().from(auditLogs).where(and(eq(auditLogs.action, "DEVICE_EVENT_TOO_OLD"), eq(auditLogs.targetId, w.deviceA.id)))).toEqual([]);
      expect(await untouched()).toEqual(before);
      expect(await warningsOf(w.deviceA.id)).toEqual({});
      expect(opsAlerts).toEqual([]);
    });

    it("24시간 안이면 늦게 왔어도 받는다(사건이 없어 늦은 기록 처리를 하지 않음)", async () => {
      const w = await world();
      const before = await untouched();
      const record = shadowRecord({ lateSec: EVENT_TOO_OLD_SEC - 60 });
      expect((await post(w.deviceA, record)).statusCode).toBe(201);
      expect(await recordsOf(record.eventId)).toHaveLength(1);
      expect(await untouched()).toEqual(before);
    });

    it("대상자가 ACTIVE가 아니면 409 RECIPIENT_NOT_ACTIVE이고 행·기기 경고·운영 알림이 없다", async () => {
      const w = await world({ status: "INACTIVE" });
      const record = shadowRecord();
      const res = await post(w.deviceA, record);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("RECIPIENT_NOT_ACTIVE");
      expect(await recordsOf(record.eventId)).toEqual([]);
      expect(await warningsOf(w.deviceA.id)).toEqual({});
      expect(opsAlerts).toEqual([]);
    });

    it("기기 토큰이 틀리거나 기기가 ACTIVE가 아니면 401이고 행이 없다", async () => {
      const w = await world();
      const forged = shadowRecord();
      const resForged = await post({ id: w.deviceB.id, token: signDeviceToken({ deviceId: w.deviceB.id, tokenId: "x" }, SECRET) }, forged);
      expect(resForged.statusCode).toBe(401);
      expect(resForged.json().error.code).toBe("AUTH_TOKEN_INVALID");
      await pool.query(`UPDATE devices SET status = 'REVOKED', revoked_at = now() WHERE id = $1`, [w.deviceA.id]);
      const revoked = shadowRecord();
      const resRevoked = await post(w.deviceA, revoked);
      expect(resRevoked.statusCode).toBe(401);
      expect(resRevoked.json().error.code).toBe("DEVICE_TOKEN_REVOKED");
      expect(await recordsOf(forged.eventId)).toEqual([]);
      expect(await recordsOf(revoked.eventId)).toEqual([]);
    });

    it("바뀌지 않음: 사건·카메라 행·사건 이력·알림·아웃박스·감사 로그·기기 경고·운영 알림이 생기지 않는다", async () => {
      const w = await world();
      const before = await untouched();
      const record = shadowRecord({ payload: { exceededAt: iso(Date.now() - 1000), shadowModel: { version: SHADOW.version, score: 1 } } });
      expect((await post(w.deviceA, record)).statusCode).toBe(201);
      expect((await post(w.deviceA, record)).statusCode).toBe(200);
      expect((await post(w.deviceB, shadowRecord())).statusCode).toBe(201);
      expect(await untouched()).toEqual(before);
      expect(await incidentsOf(w.recipientId)).toEqual([]);
      expect(await warningsOf(w.deviceA.id)).toEqual({});
      expect(opsAlerts).toEqual([]);
      expect(sent).toEqual([]);
      // 로그에는 기기·이벤트 ID와 결과만 남고 점수는 남지 않습니다.
      const lines = logLines.filter((line) => line.includes(record.eventId));
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line).not.toContain("score");
        expect(line).not.toContain(SHADOW.version);
      }
    });

    it("기록을 받은 뒤에도 같은 기기의 낙상 이벤트는 그대로 새 사건을 만든다(섀도 기록과 합치지 않음)", async () => {
      const w = await world();
      const record = shadowRecord();
      await post(w.deviceA, record);
      const res = await post(w.deviceA, fallEvent());
      expect(res.statusCode).toBe(201);
      expect(res.json().data.merged).toBe(false);
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
      // 같은 eventId로 낙상을 보내도 섀도 기록의 재전송으로 보지 않습니다(이미 받은 낙상 확인은 사건 쪽에서 따로).
      const sameId = await post(w.deviceB, fallEvent({ eventId: record.eventId }));
      expect(sameId.statusCode).toBe(201);
      expect(sameId.json().data.merged).toBe(true);
    });
  });

  describe("테스트 표시 (서버가 붙임)", () => {
    it("데모 모드 허용 기기의 사건에만 테스트 표시가 있고, 기기가 보낸 테스트 값은 무시한다", async () => {
      const demo = await world({ isDemo: true });
      await post(demo.deviceA, fallEvent({ extra: { isTest: false } }));
      expect((await incidentsOf(demo.recipientId))[0]!.isTest).toBe(true);
      const real = await world();
      await post(real.deviceA, fallEvent({ extra: { isTest: true } }));
      expect((await incidentsOf(real.recipientId))[0]!.isTest).toBe(false);
    });
  });

  it("표시 번호는 날짜별 순번이다", async () => {
    const w = await world();
    await post(w.deviceA, fallEvent());
    const rows = await db.select({ displayNo: incidents.displayNo }).from(incidents).orderBy(desc(incidents.createdAt)).limit(1);
    expect(rows[0]!.displayNo).toMatch(/^FALL-\d{8}-\d{4}$/);
  });

  describe("장시간 누움 이벤트 (#174)", () => {
    /** 누움 이벤트. 직전 10초 클립은 낙상 클립과 같은 형식입니다. */
    function lyingEvent(options: { eventId?: string; lyingMinAgo?: number; skewSec?: number; extra?: object } = {}) {
      const base = fallEvent({ eventId: options.eventId, skewSec: options.skewSec });
      const sentAt = new Date(base.sentAt).getTime();
      return {
        eventId: base.eventId,
        type: "LYING_DETECTED",
        occurredAt: base.sentAt,
        sentAt: base.sentAt,
        configVersion: "v-current",
        payload: {
          rule: "FLOOR",
          lyingSince: new Date(sentAt - (options.lyingMinAgo ?? 6) * 60_000).toISOString(),
          stillSec: 300,
          clip: base.payload.clip,
        },
        ...options.extra,
      };
    }

    it("대상자 폰이 있어도 누움 사건에는 본인 확인(SELF_CHECK)을 보내지 않는다 (#170)", async () => {
      const w = await world();
      phoneOf.set(w.recipientId, randomUUID());
      const res = await post(w.deviceA, lyingEvent());
      const notes = await notificationsOf(res.json().data.incidentId);
      expect(notes.map((n) => [n.userId, n.type])).toEqual([[w.first, "LYING_CHECK"]]);
      phoneOf.delete(w.recipientId);
    });

    it("누움 이벤트는 LYING_LONG 사건을 CONFIRM_ONLY로 만들고 1차 담당자에게만 누움 확인 알림을 보낸다", async () => {
      const w = await world();
      const res = await post(w.deviceA, lyingEvent());
      expect(res.statusCode).toBe(201);
      expect(res.json().data).toMatchObject({ merged: false, incidentMode: true });
      const [created] = await incidentsOf(w.recipientId);
      expect(created).toMatchObject({ type: "LYING_LONG", status: "NOTIFYING_1ST", escalationMode: "CONFIRM_ONLY", currentStep: 1, timerPhase: "READ", sourceDeviceId: w.deviceA.id });
      // 확인 타이머의 마감은 낙상과 같습니다(1단계에 들어간 시각 + `alert.read_timeout_sec`, F-INC-08 3번).
      expect(created!.timerDueAt!.getTime() - created!.stepEnteredAt!.getTime()).toBe(config.alert.read_timeout_sec * 1000);
      expect(created!.displayNo).toMatch(/^LYING-\d{8}-\d{4}$/);
      expect(created!.features).toMatchObject({ lyingRule: "FLOOR", stillSec: 300 });
      expect(typeof (created!.features as { lyingSince: string }).lyingSince).toBe("string");
      const notified = await notificationsOf(created!.id);
      expect(notified.map((n) => [n.userId, n.type])).toEqual([[w.first, "LYING_CHECK"]]);
      expect(notified[0]!.body).toContain("분째 누워 계십니다");
      // 보호자·대상자 본인에게는 알림도 푸시도 가지 않고, 확인 타이머 메시지가 하나 등록됩니다.
      expect(notified.some((n) => n.userId === w.guardian)).toBe(false);
      expect((await outboxOf(created!.id)).map((o) => o.messageType)).not.toContain("GUARDIAN_NOTIFY");
      expect((await outboxOf(created!.id)).filter((o) => o.messageType === "ESCALATION_TIMER")).toHaveLength(1);
      expect(await db.select().from(incidentClips).where(eq(incidentClips.incidentId, created!.id))).toHaveLength(1);
    });

    it("알림의 '{n}분째'는 기기 안의 두 시각 차이로 세어, 기기 시계가 한 시간 어긋나도 같다", async () => {
      const w = await world();
      const res = await post(w.deviceA, lyingEvent({ lyingMinAgo: 6, skewSec: 3600 }));
      expect(res.statusCode).toBe(201);
      const [n] = await notificationsOf(res.json().data.incidentId);
      expect(n!.body).toContain("6분째 누워 계십니다");
    });

    it("같은 이벤트 ID를 다시 보내면 처음 응답을 주고 사건과 알림을 더 만들지 않는다", async () => {
      const w = await world();
      const event = lyingEvent();
      const first = await post(w.deviceA, event);
      const again = await post(w.deviceA, event);
      expect(again.statusCode).toBe(200);
      expect(again.json().data.incidentId).toBe(first.json().data.incidentId);
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
      expect(await notificationsOf(first.json().data.incidentId)).toHaveLength(1);
    });

    it("진행 중인 낙상 사건이 있으면 새 사건 없이 그 사건에 기록만 한다", async () => {
      const w = await world();
      const fallId = (await post(w.deviceA, fallEvent())).json().data.incidentId as string;
      const before = (await notificationsOf(fallId)).length;
      const res = await post(w.deviceB, lyingEvent());
      expect(res.statusCode).toBe(201);
      expect(res.json().data).toMatchObject({ incidentId: fallId, merged: true });
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
      expect((await notificationsOf(fallId)).length).toBe(before);
      const cameras = await db.select().from(incidentDevices).where(eq(incidentDevices.incidentId, fallId));
      expect(cameras.map((c) => c.eventType).sort()).toEqual(["FALL_DETECTED", "LYING_DETECTED"]);
    });

    it("진행 중인 누움 확인 사건이 있을 때 온 누움 이벤트도 기록만 한다", async () => {
      const w = await world();
      const first = (await post(w.deviceA, lyingEvent())).json().data.incidentId as string;
      const res = await post(w.deviceB, lyingEvent());
      expect(res.json().data).toMatchObject({ incidentId: first, merged: true });
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
      expect(await notificationsOf(first)).toHaveLength(1);
    });

    it.each([
      { name: "현장 대응으로 끝난 지 60분 안", status: "RESOLVED", closeMethod: "VISIT", closedMinAgo: 10, isResponding: true },
      { name: "119 신고로 끝난 지 60분 안", status: "RESOLVED", closeMethod: "CALL_119", closedMinAgo: 30, isResponding: true },
      { name: "119로 넘어가 아직 끝나지 않음", status: "ESCALATED_119", closeMethod: null, closedMinAgo: null, isResponding: true },
      { name: "현장 대응으로 끝난 지 60분이 지남", status: "RESOLVED", closeMethod: "VISIT", closedMinAgo: config.incident.contact_view_after_close_min + 5, isResponding: false },
      { name: "화면으로만 끝낸 사건", status: "RESOLVED", closeMethod: "SCREEN_ONLY", closedMinAgo: 10, isResponding: false },
    ])("대응 중 판단: $name", async ({ status, closeMethod, closedMinAgo, isResponding }) => {
      const w = await world();
      const old = (await post(w.deviceA, fallEvent())).json().data.incidentId as string;
      await pool.query(
        `UPDATE incidents SET status = $2, close_method = $3, closed_at = CASE WHEN $4::int IS NULL THEN NULL ELSE now() - make_interval(mins => $4::int) END WHERE id = $1`,
        [old, status, closeMethod, closedMinAgo],
      );
      const res = await post(w.deviceB, lyingEvent());
      expect(res.statusCode).toBe(201);
      expect(res.json().data.merged).toBe(isResponding);
      expect(await incidentsOf(w.recipientId)).toHaveLength(isResponding ? 1 : 2);
      if (!isResponding) {
        expect((await incidentsOf(w.recipientId)).find((i) => i.type === "LYING_LONG")).toMatchObject({ escalationMode: "CONFIRM_ONLY" });
      }
    });

    it("회복 확인 대기 중 누움 이벤트가 오면 새 사건을 만들고 대기 사건을 '새 사건으로 이어짐'으로 끝낸다", async () => {
      const w = await world();
      const old = (await post(w.deviceA, fallEvent())).json().data.incidentId as string;
      await pool.query(`UPDATE incidents SET status = 'RECOVERY_PENDING', chain_stopped_at = now() WHERE id = $1`, [old]);
      const res = await post(w.deviceA, lyingEvent());
      expect(res.statusCode).toBe(201);
      const next = res.json().data.incidentId as string;
      expect(res.json().data.merged).toBe(false);
      const [closed] = await db.select().from(incidents).where(eq(incidents.id, old));
      expect(closed).toMatchObject({ status: "RESOLVED", closeMethod: "NEW_INCIDENT", nextIncidentId: next, closedBy: null });
      const [created] = await db.select().from(incidents).where(eq(incidents.id, next));
      expect(created).toMatchObject({ type: "LYING_LONG", escalationMode: "CONFIRM_ONLY", status: "NOTIFYING_1ST", previousIncidentId: old });
      expect((await outboxOf(old)).map((o) => o.messageType)).toContain("INCIDENT_CLOSED");
    });

    it("같은 누움 이벤트가 동시에 두 번 와도 사건은 하나다", async () => {
      const w = await world();
      const event = lyingEvent();
      const [a, b] = await Promise.all([post(w.deviceA, event), post(w.deviceA, event)]);
      expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201]);
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
    });

    it("좌표가 없는 형식 오류는 400이고 사건을 만들지 않는다", async () => {
      const w = await world();
      const bad = lyingEvent();
      delete (bad.payload as { clip?: unknown }).clip;
      const res = await post(w.deviceA, bad);
      expect(res.statusCode).toBe(400);
      expect(await incidentsOf(w.recipientId)).toHaveLength(0);
    });
  });

  describe("담당자 부재 (F-RCP-06, #194)", () => {
    const HOUR = 60 * 60 * 1000;
    const absent = async (...userIds: string[]) => {
      const now = Date.now();
      for (const userId of userIds) {
        await db.insert(userAbsences).values({ userId, startsAt: new Date(now - HOUR), endsAt: new Date(now + HOUR) });
      }
    };

    it("1차가 부재이면 낙상 사건이 2차 단계로 시작하고 1·2차 모두 알림을 받으며 운영 알림은 없다", async () => {
      const w = await world({ isGuardianAlertEnabled: false });
      await absent(w.first);
      const res = await post(w.deviceA, fallEvent());
      expect(res.statusCode).toBe(201);
      const [incident] = await incidentsOf(w.recipientId);
      expect(incident).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "READ" });
      const notes = (await notificationsOf(incident!.id)).filter((n) => n.type === "INCIDENT_STEP");
      expect(notes.map((n) => [n.userId, n.step]).sort()).toEqual([[w.first, 1], [w.second, 2]].sort());
      expect(opsAlerts.filter((o) => o.kind === "ASSIGNEES_ALL_ABSENT")).toEqual([]);
    });

    it("1·2차가 모두 부재이면 정상 체인(1단계)으로 가고 커밋 뒤 운영 알림이 간다", async () => {
      const w = await world({ isGuardianAlertEnabled: false });
      await absent(w.first, w.second);
      const res = await post(w.deviceA, fallEvent());
      expect(res.statusCode).toBe(201);
      const [incident] = await incidentsOf(w.recipientId);
      expect(incident).toMatchObject({ status: "NOTIFYING_1ST", currentStep: 1 });
      expect(opsAlerts.filter((o) => o.kind === "ASSIGNEES_ALL_ABSENT")).toEqual([
        expect.objectContaining({ kind: "ASSIGNEES_ALL_ABSENT", subjectId: incident!.id, stage: 1, reason: "ALL_ASSIGNEES_ABSENT" }),
      ]);
    });

    it("1차가 부재이면 장시간 누움 확인도 1·2차에게 같이 가고 2차 단계로 시작한다", async () => {
      const w = await world();
      await absent(w.first);
      const event = fallEvent();
      const res = await post(w.deviceA, {
        eventId: randomUUID(),
        type: "LYING_DETECTED",
        occurredAt: event.occurredAt,
        sentAt: event.sentAt,
        configVersion: "v-current",
        payload: { rule: "FLOOR", lyingSince: event.occurredAt, stillSec: 600, clip: event.payload.clip },
      });
      expect(res.statusCode).toBe(201);
      const [incident] = await incidentsOf(w.recipientId);
      expect(incident).toMatchObject({ type: "LYING_LONG", escalationMode: "CONFIRM_ONLY", status: "NOTIFYING_2ND", currentStep: 2 });
      const checks = (await notificationsOf(incident!.id)).filter((n) => n.type === "LYING_CHECK");
      expect(checks.map((n) => [n.userId, n.step]).sort()).toEqual([[w.first, 1], [w.second, 2]].sort());
    });
  });
});
