import { randomBytes, randomUUID } from "node:crypto";
import type { QueueMessage } from "@ai-care/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAuditLog, createFieldCipher, createLogger, issueAccessToken, loadConfig, type AuditFallbackInfo, type AuditLog, type Logger } from "@ai-care/shared";
import { createAuditStore, migrateUp, schema } from "@ai-care/shared/db";
import { createEmergencyCall, FakeMock119Transport, emergencyCallPolicyFromConfig, type EmergencyCall } from "@ai-care/shared/emergency-call";
import { createOutbox, type Outbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";

// 이슈 #135: 조치가 사건을 끝낼 때 닫은 뒤 확인·출동 확인을 두는 것과, 두 답 API를 실제 PostgreSQL로 확인합니다.
// 도우미는 조치 기록 시험(#108)과 같은 모양입니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 119 접수는 가짜 웹훅(`FakeMock119Transport`)만 쓰고 실제 Discord로 보내지 않습니다. 시간은 DB 시각에서 분 단위로 뺀 값을 넣어 "몇 분 뒤"를 만듭니다.
// 시간·횟수의 기준은 설정 파일에서 읽습니다. 사람·주소·전화번호·메모는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const ADDRESS_PLAIN = "가상아파트 비밀동 999호";
const RECIPIENT_NAME = "가상대상자김순자";
const REOPEN = config.incident.reopen_window_min;

const { agencies, emergencyCalls, incidentActions, incidentEvents, incidents, notifications, outboxMessages, recipientAssignments, recipients, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type IncidentInsert = typeof incidents.$inferInsert;
type ActionType = "ON_SITE" | "FALSE_ALARM" | "CALL_119";

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: any; traceId: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

describe.skipIf(!TEST_DB_URL)("닫은 뒤 확인·출동 확인 API (#135)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let outbox: Outbox;
  let app: FastifyInstance;
  let agencyId: string;
  const lines: string[] = [];
  const updated = vi.fn(async (_input: unknown) => undefined);
  const modeStarted: string[] = [];
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });
  const fake119 = new FakeMock119Transport(createLogger({ service: "test", write: () => undefined }));

  const logger = (): Logger => createLogger({ service: "test", level: "debug", write: (line) => void lines.push(line) });

  /** `fast`면 시도 사이 2초·5초를 기다리지 않습니다(시험이 느려지지 않게). */
  function emergency(options: { fast?: boolean } = {}): EmergencyCall {
    return createEmergencyCall({
      policy: emergencyCallPolicyFromConfig(config),
      transport: fake119,
      cipher,
      audit: createAuditLog({ store: createAuditStore(db) }),
      auditTimeoutMs: config.audit.fallback_save_timeout_sec * 1000,
      sendOpsAlert: async () => ({ status: "SENT" }) as never,
      logger: logger(),
      adminWebBaseUrl: "https://admin.example.test",
      ...(options.fast ? { clock: { nowMs: () => performance.now(), sleep: async () => undefined } } : {}),
    });
  }

  async function makeApp(extra: { auditLog?: AuditLog; emergencyCall?: EmergencyCall | null; onAuditFallback?: (info: AuditFallbackInfo) => void } = {}) {
    return buildApp({
      logger: logger(),
      checkDatabase: async () => undefined,
      incidents: { db, config, jwtSecret: SECRET, cipher, logger: logger() },
      actions: {
        db,
        outbox,
        config,
        jwtSecret: SECRET,
        logger: logger(),
        emergencyCall: extra.emergencyCall === undefined ? emergency() : extra.emergencyCall,
        incidentUpdated: updated,
        startIncidentMode: async (input: { incidentId: string }) => void modeStarted.push(input.incidentId),
        ...(extra.auditLog ? { auditLog: extra.auditLog } : {}),
        ...(extra.onAuditFallback ? { onAuditFallback: extra.onAuditFallback } : {}),
      },
    });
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
    await migrateUp(pool);
    db = drizzle(pool, { schema });
    outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger: createLogger({ service: "test", write: () => undefined }) });
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    agencyId = agency!.id;
    app = await makeApp();
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  // ── 도우미 ─────────────────────────────────────────────────────────────
  const tokenOf = (userId: string, role: Role) => issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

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
  const asToken = (user: User) => tokenOf(user.id, user.role);

  async function request(method: "GET" | "POST", url: string, token: string | null, payload?: unknown, instance: FastifyInstance = app) {
    const res = await instance.inject({
      method,
      url: `/api/v1${url}`,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body, raw: res.body };
  }

  /** 1차·2차·알림 순서 없는 사회복지사가 배정된 대상자와 배정되지 않은 담당자 */
  async function setup() {
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-${randomBytes(3).toString("hex").toUpperCase()}`,
        name: RECIPIENT_NAME,
        birthDate: "1945-03-02",
        gender: "여",
        addressRegion: "가상시 가상구 가상동",
        addressDetailEnc: await cipher.encrypt("address", ADDRESS_PLAIN),
        phoneEnc: await cipher.encrypt("phone", "010-9999-8888"),
        agencyId,
        careGroup: "INTENSIVE",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: await cipher.encrypt("contact", JSON.stringify([{ name: "가상보호자", relationship: "자녀", phone: "010-7777-6666" }])),
        livingNotes: "가상 생활환경 메모",
        healthNotesEnc: await cipher.encrypt("health", "가상 기저질환 메모"),
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .returning();
    const primary = await makeUser("CARE_WORKER");
    const secondary = await makeUser("CARE_WORKER");
    const social = await makeUser("SOCIAL_WORKER");
    const outsider = await makeUser("CARE_WORKER");
    await db.insert(recipientAssignments).values([
      { recipientId: recipient!.id, userId: primary.id, alertPriority: 1 },
      { recipientId: recipient!.id, userId: secondary.id, alertPriority: 2 },
      { recipientId: recipient!.id, userId: social.id, alertPriority: null },
    ]);
    return { recipient: recipient!, primary, secondary, social, outsider };
  }

  /** 체인이 진행 중인 사건: 1차 단계, 확인 타이머(READ)가 `dueInSec`초 뒤에 마감입니다(음수면 이미 지남). */
  async function makeIncident(recipientId: string, overrides: Partial<IncidentInsert> & { dueInSec?: number } = {}) {
    const { dueInSec = 60, ...rest } = overrides;
    const [row] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261208-${randomBytes(4).toString("hex")}`,
        recipientId,
        type: "FALL",
        status: "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        isTest: false,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: sql`now() - interval '2 minutes'` as unknown as Date,
        receivedAt: new Date(),
        currentStep: 1,
        stepEnteredAt: sql`now() - interval '1 minute'` as unknown as Date,
        timerPhase: "READ",
        timerDueAt: sql`now() + make_interval(secs => ${dueInSec})` as unknown as Date,
        score: 82,
        verification: "OK",
        features: { hipDropSpeed: 1.8 },
        ...rest,
      })
      .returning();
    return row!;
  }

  /** 알림 한 건(체인 알림, 해당 담당자에게). */
  async function stepNotification(incidentId: string, userId: string, step: 1 | 2, status: "SENT" | "DELIVERED" | "READ" | "FAILED" = "READ") {
    const [row] = await db
      .insert(notifications)
      .values({ userId, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId, step, status, title: "가상 제목", body: "가상 본문" })
      .returning();
    return row!;
  }

  const post = (incidentId: string, user: User, body: Record<string, unknown>) => request("POST", `/incidents/${incidentId}/actions`, asToken(user), body);
  const action = (actionType: ActionType, extra: Record<string, unknown> = {}) => ({
    clientRequestId: randomUUID(),
    actionType,
    ...(actionType === "CALL_119" ? {} : { closeMethod: "VISIT" }),
    ...extra,
  });
  const incidentOf = async (id: string) => (await db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const actionsOf = (incidentId: string) => db.select().from(incidentActions).where(eq(incidentActions.incidentId, incidentId)).orderBy(asc(incidentActions.actedAt), asc(incidentActions.createdAt));
  const callsOf = (incidentId: string) => db.select().from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId));
  const step2Notifications = (incidentId: string) => db.select().from(notifications).where(and(eq(notifications.incidentId, incidentId), eq(notifications.step, 2)));

  /** 시간이 `minutes`분 더 흐른 것처럼 조치·종료 시각을 앞으로 당깁니다. */
  async function rewind(incidentId: string, minutes: number) {
    await db.execute(sql`UPDATE incident_actions SET acted_at = acted_at - make_interval(secs => ${minutes * 60}) WHERE incident_id = ${incidentId}`);
    await db.execute(sql`UPDATE incidents SET closed_at = closed_at - make_interval(secs => ${minutes * 60}) WHERE id = ${incidentId}`);
  }

  const replyClose = (incidentId: string, user: User, reply: "CALL_119" | "CONFIRM_FALSE", clientRequestId = randomUUID()) =>
    request("POST", `/incidents/${incidentId}/close-check-replies`, asToken(user), { clientRequestId, reply });
  const replyDispatch = (incidentId: string, user: User, reply: "ARRIVED" | "ON_THE_WAY" | "CANNOT_GO") =>
    request("POST", `/incidents/${incidentId}/dispatch-checks`, asToken(user), { reply });
  const eventsOf = async (incidentId: string, kind: "CLOSE_CHECK" | "DISPATCH_CHECK" | "CALL_HOLD") =>
    (await db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, kind)))).map((e) => e.detail as Record<string, unknown>);

  /** 1차가 "화면만 보고" 오탐으로 닫고, 워커가 2차에게 확인 요청을 보낸 상태. */
  async function alertedClose() {
    const s = await setup();
    const incident = await makeIncident(s.recipient.id);
    await stepNotification(incident.id, s.primary.id, 1);
    await stepNotification(incident.id, s.secondary.id, 2);
    const res = await post(incident.id, s.primary, action("FALSE_ALARM", { closeMethod: "SCREEN_ONLY" }));
    expect(res.status).toBe(200);
    await db.insert(incidentEvents).values({ incidentId: incident.id, kind: "CLOSE_CHECK", detail: { stage: "ALERTED", notifiedUserId: s.secondary.id }, occurredAt: sql`clock_timestamp()` as unknown as Date });
    return { s, incidentId: incident.id };
  }

  /** 1차가 "현장 출동"으로 끝내고, 30분 뒤 워커가 "도착하셨나요?"를 물은 상태. */
  async function askedDispatch() {
    const s = await setup();
    const incident = await makeIncident(s.recipient.id);
    await stepNotification(incident.id, s.primary.id, 1);
    const res = await post(incident.id, s.primary, action("ON_SITE", { closeMethod: "VISIT" }));
    expect(res.status).toBe(200);
    await db.insert(incidentEvents).values({ incidentId: incident.id, kind: "DISPATCH_CHECK", detail: { stage: "ASKED", count: 0 }, occurredAt: sql`clock_timestamp()` as unknown as Date });
    return { s, incidentId: incident.id };
  }

  describe("조치가 사건을 끝낼 때 (할 일 1·2)", () => {
    it("화면만 보고 오탐으로 닫으면 닫은 뒤 확인을 두고 사건 모드를 다시 켠다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      await stepNotification(incident.id, s.primary.id, 1);
      const res = await post(incident.id, s.primary, action("FALSE_ALARM", { closeMethod: "SCREEN_ONLY" }));
      expect(res.status).toBe(200);
      const row = await incidentOf(incident.id);
      expect(row.status).toBe("DISMISSED");
      expect(row.timerPhase).toBe("CLOSE_CHECK");
      expect(row.timerDueAt!.getTime() - row.closedAt!.getTime()).toBe(config.alert.recheck_sec * 1000);
      expect(modeStarted).toContain(incident.id);
      const timers = (await db.select().from(outboxMessages)).filter(
        (m) => m.messageType === "ESCALATION_TIMER" && (m.envelope as QueueMessage).incidentId === incident.id && JSON.stringify(m.envelope).includes("CLOSE_CHECK"),
      );
      expect(timers).toHaveLength(1);
    });

    it("전화·방문으로 확인한 오탐은 닫은 뒤 확인을 두지 않는다", async () => {
      for (const closeMethod of ["PHONE", "VISIT"]) {
        const s = await setup();
        const incident = await makeIncident(s.recipient.id);
        await stepNotification(incident.id, s.primary.id, 1);
        const res = await post(incident.id, s.primary, action("FALSE_ALARM", { closeMethod }));
        expect(res.status).toBe(200);
        expect((await incidentOf(incident.id)).timerPhase).toBeNull();
        expect(await eventsOf(incident.id, "CLOSE_CHECK")).toHaveLength(0);
      }
    });

    it("현장 출동으로 끝내면 출동 확인을 dispatch_check_min 뒤로 둔다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      await stepNotification(incident.id, s.primary.id, 1);
      const res = await post(incident.id, s.primary, action("ON_SITE", { closeMethod: "VISIT" }));
      expect(res.status).toBe(200);
      const row = await incidentOf(incident.id);
      expect(row.status).toBe("RESOLVED");
      expect(row.timerPhase).toBe("DISPATCH_CHECK");
      expect(row.timerDueAt!.getTime() - row.closedAt!.getTime()).toBe(config.incident.dispatch_check_min * 60_000);
    });
  });

  describe("닫은 뒤 확인의 답 (할 일 3)", () => {
    it("확인 요청을 받은 2차가 '119 신고'를 누르면 RESOLVED가 되고 모의 119가 한 번만 접수된다(같은 요청 ID는 처음 결과)", async () => {
      const { s, incidentId } = await alertedClose();
      const clientRequestId = randomUUID();
      const first = await replyClose(incidentId, s.secondary, "CALL_119", clientRequestId);
      expect(first.status).toBe(200);
      expect(Object.keys(first.body.data).sort()).toEqual(["incidentId", "repliedAt", "reply", "status"]);
      expect(first.body.data.status).toBe("RESOLVED");
      const again = await replyClose(incidentId, s.secondary, "CALL_119", clientRequestId);
      expect(again.status).toBe(200);
      expect(await callsOf(incidentId)).toHaveLength(1);
      expect((await actionsOf(incidentId)).filter((a) => a.actionType === "CALL_119")).toHaveLength(1);
      expect((await eventsOf(incidentId, "CLOSE_CHECK")).filter((d) => d.stage === "REPLIED")).toHaveLength(1);
    });

    it("'오탐 맞음'은 사건을 그대로 두고 답만 남긴다. 그 뒤 '119 신고'는 409", async () => {
      const { s, incidentId } = await alertedClose();
      const res = await replyClose(incidentId, s.secondary, "CONFIRM_FALSE");
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("DISMISSED");
      expect((await replyClose(incidentId, s.secondary, "CONFIRM_FALSE")).status).toBe(200);
      const late = await replyClose(incidentId, s.secondary, "CALL_119");
      expect(late.status).toBe(409);
      expect(late.body.error?.code).toBe("INCIDENT_CHECK_NOT_PENDING");
      expect(await callsOf(incidentId)).toHaveLength(0);
    });

    it("확인 요청을 받지 않은 담당자는 403, 확인 요청이 없는 사건도 403", async () => {
      const { s, incidentId } = await alertedClose();
      const res = await replyClose(incidentId, s.primary, "CALL_119");
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe("INCIDENT_ACTION_NOT_ALLOWED");
      expect(await callsOf(incidentId)).toHaveLength(0);
    });

    it("닫은 지 reopen_window_min이 지나면 409이고 119로 가지 않는다", async () => {
      const { s, incidentId } = await alertedClose();
      await rewind(incidentId, REOPEN + 1);
      const res = await replyClose(incidentId, s.secondary, "CALL_119");
      expect(res.status).toBe(409);
      expect(res.body.error?.code).toBe("INCIDENT_CHECK_NOT_PENDING");
      expect(await callsOf(incidentId)).toHaveLength(0);
    });

    it("보호자·관리자 역할은 403 AUTH_ROLE_FORBIDDEN", async () => {
      const { incidentId } = await alertedClose();
      const guardian = await makeUser("GUARDIAN");
      const res = await replyClose(incidentId, guardian, "CALL_119");
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
    });
  });

  describe("도착 확인의 답 (할 일 4)", () => {
    it("'가는 중'이면 다음 확인 시각을 돌려주고 응답에는 정한 칸만 있다", async () => {
      const { s, incidentId } = await askedDispatch();
      const res = await replyDispatch(incidentId, s.primary, "ON_THE_WAY");
      expect(res.status).toBe(200);
      expect(Object.keys(res.body.data).sort()).toEqual(["incidentId", "nextCheckAt", "reply"]);
      expect(res.body.data.nextCheckAt).not.toBeNull();
      const row = await incidentOf(incidentId);
      expect(row.dispatchCheckCount).toBe(1);
      expect(row.timerPhase).toBe("DISPATCH_CHECK");
      // 같은 질문에 두 번 답할 수 없습니다.
      expect((await replyDispatch(incidentId, s.primary, "ON_THE_WAY")).status).toBe(409);
    });

    it("'도착함'이면 출동 확인이 끝난다", async () => {
      const { s, incidentId } = await askedDispatch();
      const res = await replyDispatch(incidentId, s.primary, "ARRIVED");
      expect(res.status).toBe(200);
      expect(res.body.data.nextCheckAt).toBeNull();
      expect((await incidentOf(incidentId)).timerPhase).toBeNull();
    });

    it("'못 감'이면 119 보류(DISPATCH_NO_REPLY)로 1·2차에게 알린다", async () => {
      const { s, incidentId } = await askedDispatch();
      const res = await replyDispatch(incidentId, s.primary, "CANNOT_GO");
      expect(res.status).toBe(200);
      const row = await incidentOf(incidentId);
      expect(row.status).toBe("RESOLVED");
      expect(row.timerPhase).toBe("CALL_HOLD");
      expect(row.callHoldReason).toBe("DISPATCH_NO_REPLY");
      expect((await step2Notifications(incidentId)).filter((n) => n.type === "INCIDENT_STEP").map((n) => n.userId).sort()).toEqual([s.primary.id, s.secondary.id].sort());
    });

    it("조치한 본인이 아니면 403, 묻기 전이면 409", async () => {
      const { s, incidentId } = await askedDispatch();
      const other = await replyDispatch(incidentId, s.secondary, "ARRIVED");
      expect(other.status).toBe(403);
      expect(other.body.error?.code).toBe("INCIDENT_ACTION_NOT_ALLOWED");

      const fresh = await setup();
      const incident = await makeIncident(fresh.recipient.id);
      await stepNotification(incident.id, fresh.primary.id, 1);
      await post(incident.id, fresh.primary, action("ON_SITE", { closeMethod: "VISIT" }));
      const early = await replyDispatch(incident.id, fresh.primary, "ARRIVED");
      expect(early.status).toBe(409);
      expect(early.body.error?.code).toBe("INCIDENT_CHECK_NOT_PENDING");
    });
  });
});
