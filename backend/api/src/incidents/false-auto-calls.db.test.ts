import { randomBytes, randomUUID } from "node:crypto";
import { RecipientAdminDetail } from "@ai-care/contracts";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createFieldCipher,
  createLogger,
  createOpsAlerter,
  createPgDedupe,
  FakeOpsAlertTransport,
  issueAccessToken,
  loadConfig,
  type Logger,
} from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox, type Outbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";
import { countFalseAutoCalls, createFalseAutoCallCheck } from "./false-auto-calls.js";

// 이슈 #677 잘못된 자동 신고 집계(F-INC-04 6번, 부록 B 354번)를 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다.
// 조치 기록(오탐 조치)·결과 분류·관리자 대상자 상세 API를 함께 띄우고, 운영 알림은 실제 발송 함수(`createOpsAlerter`)에
// 가짜 전송(`FakeOpsAlertTransport`)과 DB 중복 방지(`processed_messages`)를 끼워 봅니다. 사람·주소·전화번호는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const WINDOW_DAY = config.alert.false_call_window_day;
const THRESHOLD = config.alert.false_call_alert_count;

const { agencies, emergencyCalls, incidents, recipientAssignments, recipients, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type IncidentInsert = typeof incidents.$inferInsert;
type Trigger = (typeof emergencyCalls.$inferInsert)["trigger"];

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: any; traceId: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

describe.skipIf(!TEST_DB_URL)("잘못된 자동 신고 집계 (#677)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let outbox: Outbox;
  let app: FastifyInstance;
  let agencyId: string;
  const lines: string[] = [];
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });
  const logger = (): Logger => createLogger({ service: "test", level: "debug", write: (line) => void lines.push(line) });
  const transport = new FakeOpsAlertTransport(createLogger({ service: "test", write: () => undefined }));

  beforeAll(async () => {
    // 시험은 기준 건수가 2 이상이라고 봅니다(기준 바로 아래와 기준을 나눠 보려고). 설정이 바뀌면 이 시험을 고칩니다.
    expect(THRESHOLD).toBeGreaterThanOrEqual(2);
    dbName = `ai_care_test_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const url = new URL(TEST_DB_URL as string);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    pool.on("error", () => {});
    await migrateUp(pool);
    db = drizzle(pool, { schema });
    outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger: createLogger({ service: "test", write: () => undefined }) });
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    agencyId = agency!.id;
    const sendOpsAlert = createOpsAlerter({ transport, dedupe: createPgDedupe(pool), logger: logger(), policy: { attempts: 1, delaysSec: [], timeoutSec: 1 } });
    const checkFalseAutoCalls = createFalseAutoCallCheck({ db, config, sendOpsAlert, logger: logger() });
    app = await buildApp({
      logger: logger(),
      checkDatabase: async () => undefined,
      incidents: { db, config, jwtSecret: SECRET, cipher, logger: logger(), checkFalseAutoCalls },
      actions: { db, outbox, config, jwtSecret: SECRET, logger: logger(), emergencyCall: null, checkFalseAutoCalls },
      recipients: { db, config, jwtSecret: SECRET, cipher, outbox },
    });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(() => {
    transport.setMode({ kind: "always-success" });
  });

  // ── 도우미 ─────────────────────────────────────────────────────────────
  async function makeUser(role: Role) {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: `가상${role}${randomBytes(2).toString("hex")}`,
        phoneEnc: await cipher.encrypt("phone", "010-0000-0000"),
        role,
        status: "ACTIVE",
        agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    return row!;
  }
  type User = Awaited<ReturnType<typeof makeUser>>;
  const tokenOf = (user: User) => issueAccessToken({ userId: user.id, role: user.role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function request(method: "GET" | "POST" | "PUT", url: string, user: User, payload?: unknown) {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${tokenOf(user)}` },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body, raw: res.body };
  }

  async function setup() {
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-${randomBytes(3).toString("hex").toUpperCase()}`,
        name: "가상대상자",
        birthDate: "1945-03-02",
        gender: "여",
        addressRegion: "가상시 가상구 가상동",
        addressDetailEnc: await cipher.encrypt("address", "가상아파트 999호"),
        phoneEnc: await cipher.encrypt("phone", "010-9999-8888"),
        agencyId,
        careGroup: "INTENSIVE",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: await cipher.encrypt("contact", JSON.stringify([{ name: "가상보호자", relationship: "자녀", phone: "010-7777-6666" }])),
        livingNotes: null,
        healthNotesEnc: null,
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: false,
        status: "ACTIVE",
      })
      .returning();
    const primary = await makeUser("CARE_WORKER");
    const admin = await makeUser("ADMIN");
    await db.insert(recipientAssignments).values([{ recipientId: recipient!.id, userId: primary.id, alertPriority: 1 }]);
    return { recipient: recipient!, primary, admin };
  }

  /** 119(모의)로 넘어간 진행 중 사건과 그 접수 기록. `trigger`가 `MANUAL`이면 담당자의 119 신고입니다. */
  async function escalatedIncident(recipientId: string, trigger: Trigger = "NO_RESPONSE", overrides: Partial<IncidentInsert> = {}) {
    const [row] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261218-${randomBytes(4).toString("hex")}`,
        recipientId,
        type: "FALL",
        status: "ESCALATED_119",
        escalationMode: "CHAIN",
        isTest: false,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: sql`now() - interval '2 hours'` as unknown as Date,
        receivedAt: new Date(),
        currentStep: 2,
        stepEnteredAt: sql`now() - interval '1 hour'` as unknown as Date,
        escalatedAt: sql`now() - interval '30 minutes'` as unknown as Date,
        timerPhase: null,
        timerDueAt: null,
        score: 82,
        verification: "OK",
        features: { hipDropSpeed: 1.8 },
        ...overrides,
      })
      .returning();
    await db.insert(emergencyCalls).values({ incidentId: row!.id, trigger, payloadEnc: await cipher.encrypt("emergency_call", "{}") });
    return row!;
  }

  const falseAlarm = (incidentId: string, user: User) =>
    request("POST", `/incidents/${incidentId}/actions`, user, { clientRequestId: randomUUID(), actionType: "FALSE_ALARM", closeMethod: "VISIT" });
  const adminDetail = async (recipientId: string, user: User) => {
    const res = await request("GET", `/recipients/${recipientId}`, user);
    expect(res.status, res.raw).toBe(200);
    return RecipientAdminDetail.parse(res.body.data);
  };
  const alertsFor = (recipientId: string) => transport.sent.filter((content) => content.includes(recipientId));

  /** 기준 건수까지 자동 신고 사건을 오탐 조치로 끝냅니다. 마지막 한 건 직전까지는 알림이 없어야 합니다. */
  async function reachThreshold(s: Awaited<ReturnType<typeof setup>>) {
    for (let i = 1; i <= THRESHOLD; i += 1) {
      const incident = await escalatedIncident(s.recipient.id);
      const res = await falseAlarm(incident.id, s.primary);
      expect(res.status, res.raw).toBe(200);
      expect(alertsFor(s.recipient.id)).toHaveLength(i < THRESHOLD ? 0 : 1);
    }
  }

  // ── 완료 조건 ─────────────────────────────────────────────────────────
  it("자동 신고 사건을 기간 안에 기준 건수만큼 오탐으로 끝내면 운영 알림이 한 번 가고, 더 쌓여도 같은 기간에는 다시 가지 않는다 (완료 조건 1)", async () => {
    const s = await setup();
    await reachThreshold(s);
    // 한 건 더 오탐으로 끝내도(조치·결과 분류 모두) 같은 기간 창에서는 다시 보내지 않습니다.
    const more = await escalatedIncident(s.recipient.id);
    expect((await falseAlarm(more.id, s.primary)).status).toBe(200);
    expect((await request("PUT", `/incidents/${more.id}/outcome`, s.primary, { outcome: "FALSE_ALARM", falseAlarmReason: "PICK_UP" })).status).toBe(200);
    expect(alertsFor(s.recipient.id)).toHaveLength(1);
    expect(alertsFor(s.recipient.id)[0]).toContain("FALSE_AUTO_CALL_REPEATED");
    expect(alertsFor(s.recipient.id)[0]).toContain(`FALSE_AUTO_CALLS_${THRESHOLD}`);
  });

  it("알림 본문에는 대상자 번호(ID)만 있고 이름·전화번호·주소가 없다 (완료 조건 4)", async () => {
    const s = await setup();
    await reachThreshold(s);
    const [content] = alertsFor(s.recipient.id);
    expect(content).toContain(s.recipient.id);
    expect(content).not.toMatch(/가상대상자|가상아파트|가상보호자|010-|RC-/);
  });

  it("관리자 대상자 상세에 잘못된 자동 신고 수와 경고가 실린다. 기준 아래면 경고는 거짓이다 (완료 조건 3의 서버 쪽)", async () => {
    const s = await setup();
    const first = await escalatedIncident(s.recipient.id);
    expect((await falseAlarm(first.id, s.primary)).status).toBe(200);
    expect(await adminDetail(s.recipient.id, s.admin)).toMatchObject({ falseAutoCallCount: 1, isFalseAutoCallWarning: THRESHOLD <= 1 });
    for (let i = 2; i <= THRESHOLD; i += 1) {
      const incident = await escalatedIncident(s.recipient.id);
      expect((await falseAlarm(incident.id, s.primary)).status).toBe(200);
    }
    expect(await adminDetail(s.recipient.id, s.admin)).toMatchObject({ falseAutoCallCount: THRESHOLD, isFalseAutoCallWarning: true });
    // 담당자 상세에는 싣지 않습니다(관리자만).
    const staff = await request("GET", `/recipients/${s.recipient.id}`, s.primary);
    expect(staff.body.data).not.toHaveProperty("falseAutoCallCount");
  });

  it("결과 분류에 오탐을 넣어도 한 건으로 세고, 기준에 닿으면 알림이 간다", async () => {
    const s = await setup();
    for (let i = 1; i <= THRESHOLD; i += 1) {
      // 현장 대응으로 끝낸 자동 신고 사건에 나중에 결과 분류 오탐을 넣는 경우
      const incident = await escalatedIncident(s.recipient.id);
      expect((await request("POST", `/incidents/${incident.id}/actions`, s.primary, { clientRequestId: randomUUID(), actionType: "ON_SITE", closeMethod: "VISIT" })).status).toBe(200);
      expect(alertsFor(s.recipient.id)).toHaveLength(0);
      const res = await request("PUT", `/incidents/${incident.id}/outcome`, s.primary, { outcome: "FALSE_ALARM", falseAlarmReason: "PICK_UP" });
      expect(res.status, res.raw).toBe(200);
    }
    expect(alertsFor(s.recipient.id)).toHaveLength(1);
    expect((await adminDetail(s.recipient.id, s.admin)).falseAutoCallCount).toBe(THRESHOLD);
  });

  it("테스트 사건·모의 낙상 사건·담당자의 119 신고(MANUAL)는 세지 않는다 (완료 조건 2)", async () => {
    const s = await setup();
    const excluded = [
      await escalatedIncident(s.recipient.id, "NO_RESPONSE", { isTest: true }),
      await escalatedIncident(s.recipient.id, "NO_RESPONSE", { mockFallScenario: "LYING", mockFallRequestedBy: s.admin.id }),
      await escalatedIncident(s.recipient.id, "MANUAL"),
    ];
    for (const incident of excluded) {
      expect((await falseAlarm(incident.id, s.primary)).status).toBe(200);
    }
    expect(await countFalseAutoCalls(db, s.recipient.id, config)).toMatchObject({ count: 0, isWarning: false });
    expect(alertsFor(s.recipient.id)).toHaveLength(0);
    expect(await adminDetail(s.recipient.id, s.admin)).toMatchObject({ falseAutoCallCount: 0, isFalseAutoCallWarning: false });
  });

  it("기간보다 오래전에 오탐으로 분류한 사건과 오탐이 아닌 결과는 세지 않는다", async () => {
    const s = await setup();
    const old = await escalatedIncident(s.recipient.id);
    expect((await falseAlarm(old.id, s.primary)).status).toBe(200);
    await db.execute(sql`UPDATE incidents SET outcome_at = now() - make_interval(days => ${WINDOW_DAY + 1}) WHERE id = ${old.id}`);
    const real = await escalatedIncident(s.recipient.id);
    expect((await request("POST", `/incidents/${real.id}/actions`, s.primary, { clientRequestId: randomUUID(), actionType: "ON_SITE", closeMethod: "VISIT" })).status).toBe(200);
    expect((await request("PUT", `/incidents/${real.id}/outcome`, s.primary, { outcome: "REAL_FALL", falseAlarmReason: null })).status).toBe(200);
    expect(await countFalseAutoCalls(db, s.recipient.id, config)).toMatchObject({ count: 0 });
  });

  it("운영 알림 발송이 실패해도 오탐 조치는 저장된다", async () => {
    const s = await setup();
    transport.setMode({ kind: "always-fail" });
    for (let i = 1; i <= THRESHOLD; i += 1) {
      const incident = await escalatedIncident(s.recipient.id);
      const res = await falseAlarm(incident.id, s.primary);
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data).toMatchObject({ status: "RESOLVED" });
    }
    expect(transport.attemptCount).toBe(1);
    expect(lines.some((line) => line.includes("운영 알림 발송 실패"))).toBe(true);
  });
});
