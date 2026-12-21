import { randomBytes, randomUUID } from "node:crypto";
import { ActionResponse, IncidentDetail, type QueueMessage } from "@ai-care/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAuditLog, createFieldCipher, createLogger, issueAccessToken, loadConfig, type AuditFallbackInfo, type AuditLog, type Logger } from "@ai-care/shared";
import { createAuditStore, migrateUp, schema } from "@ai-care/shared/db";
import { createEmergencyCall, FakeMock119Transport, emergencyCallPolicyFromConfig, listUnacceptedEmergencyCalls, type EmergencyCall } from "@ai-care/shared/emergency-call";
import {
  createEscalationPhaseRegistry,
  createStepTimeoutHandlers,
  createTimerScheduleFailureHook,
  enqueueEscalationTimer,
  runEscalationPhase,
} from "@ai-care/shared/escalation";
import { createOutbox, type Outbox, type OutboxContext } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";
import type { ActionClosedEvent } from "./actions.service.js";

// 이슈 #108 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 119 접수는 가짜 웹훅(`FakeMock119Transport`)만 쓰고 실제 Discord로 보내지 않습니다. 시간은 DB 시각에서 분 단위로 뺀 값을 넣어 "몇 분 뒤"를 만듭니다.
// 시간·횟수의 기준은 설정 파일에서 읽습니다. 사람·주소·전화번호·메모는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const ADDRESS_PLAIN = "가상아파트 비밀동 999호";
const RECIPIENT_NAME = "가상대상자김순자";
const MEMO_PLAIN = "가상 메모: 전화 통화 후 방문 중";
const REOPEN = config.incident.reopen_window_min;
const AFTER_CLOSE = config.incident.contact_view_after_close_min;

const { agencies, auditLogs, emergencyCalls, guardians, incidentActions, incidentEvents, incidents, notificationEvents, notifications, outboxMessages, recipientAssignments, recipients, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type IncidentInsert = typeof incidents.$inferInsert;
type ActionType = "ON_SITE" | "FALSE_ALARM" | "CALL_119" | "ESCALATE_CHAIN";

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: any; traceId: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

describe.skipIf(!TEST_DB_URL)("조치 기록 (#108)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let outbox: Outbox;
  let app: FastifyInstance;
  let agencyId: string;
  const lines: string[] = [];
  const updated = vi.fn(async (_input: unknown) => undefined);
  const closed: ActionClosedEvent[] = [];
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });
  const fake119 = new FakeMock119Transport(createLogger({ service: "test", write: () => undefined }));

  /** 이 사건의 아웃박스 행(메시지 종류별) */
  const outboxOf = async (incidentId: string, type: string) =>
    (await db.select().from(outboxMessages).where(eq(outboxMessages.messageType, type))).filter((row) => (row.envelope as { incidentId: string | null }).incidentId === incidentId);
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
        afterClose: async (_ctx: OutboxContext, event: ActionClosedEvent) => void closed.push(event),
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
    // 정리 때 `DROP DATABASE … WITH (FORCE)`가 닫히는 중인 연결을 끊어도 시험이 실패하지 않게 합니다(#812).
    pool.on("error", () => {});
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
  type World = Awaited<ReturnType<typeof setup>>;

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
    ...(actionType === "CALL_119" || actionType === "ESCALATE_CHAIN" ? {} : { closeMethod: "VISIT" }),
    ...extra,
  });
  const incidentOf = async (id: string) => (await db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const actionsOf = (incidentId: string) => db.select().from(incidentActions).where(eq(incidentActions.incidentId, incidentId)).orderBy(asc(incidentActions.actedAt), asc(incidentActions.createdAt));
  const callsOf = (incidentId: string) => db.select().from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId));
  const auditRows = (incidentId: string) => db.select().from(auditLogs).where(and(eq(auditLogs.targetId, incidentId), eq(auditLogs.action, "INCIDENT_ACTION_RECORDED")));
  const detail = (incidentId: string, user: User) => request("GET", `/incidents/${incidentId}`, asToken(user));
  const step2Notifications = (incidentId: string) => db.select().from(notifications).where(and(eq(notifications.incidentId, incidentId), eq(notifications.step, 2)));

  /** 시간이 `minutes`분 더 흐른 것처럼 조치·종료 시각을 앞으로 당깁니다. */
  async function rewind(incidentId: string, minutes: number) {
    await db.execute(sql`UPDATE incident_actions SET acted_at = acted_at - make_interval(secs => ${minutes * 60}) WHERE incident_id = ${incidentId}`);
    // 조치 `FALSE_ALARM`의 자동 결과 분류는 조치 시각과 같은 `outcome_at`으로 구분하므로(#160) 함께 당깁니다.
    await db.execute(
      sql`UPDATE incidents SET closed_at = closed_at - make_interval(secs => ${minutes * 60}), outcome_at = outcome_at - make_interval(secs => ${minutes * 60}) WHERE id = ${incidentId}`,
    );
  }

  const registry = () => createEscalationPhaseRegistry(createStepTimeoutHandlers({ alert: config.alert, logger: logger() }));

  // ── 저장과 체인 정지 ────────────────────────────────────────────────────
  describe("조치 저장 (할 일 1)", () => {
    it("현장 대응은 RESOLVED, 오탐은 DISMISSED(결과 분류 오탐 자동), 119 신고는 RESOLVED + 모의 119 접수 1건이다", async () => {
      const s = await setup();
      const onSite = await makeIncident(s.recipient.id);
      const res = await post(onSite.id, s.primary, action("ON_SITE", { closeMethod: "PHONE", memo: MEMO_PLAIN }));
      expect(res.status, res.raw).toBe(200);
      const data = ActionResponse.parse(res.body.data);
      expect(data).toMatchObject({ incidentId: onSite.id, status: "RESOLVED", action: { actionType: "ON_SITE", actedBy: s.primary.id } });
      const row = await incidentOf(onSite.id);
      expect(row).toMatchObject({ status: "RESOLVED", closeMethod: "PHONE", closedBy: s.primary.id, timerPhase: null, timerDueAt: null });
      expect(row.closedAt).not.toBeNull();
      expect(row.chainStoppedAt).not.toBeNull();
      expect(row.outcome).toBeNull();
      const [saved] = await actionsOf(onSite.id);
      expect(saved).toMatchObject({ userId: s.primary.id, actionType: "ON_SITE", closeMethod: "PHONE", memo: MEMO_PLAIN });

      const s2 = await setup();
      const falseAlarm = await makeIncident(s2.recipient.id);
      const res2 = await post(falseAlarm.id, s2.primary, action("FALSE_ALARM", { closeMethod: "SCREEN_ONLY" }));
      expect(res2.status, res2.raw).toBe(200);
      expect(res2.body.data.status).toBe("DISMISSED");
      expect(await incidentOf(falseAlarm.id)).toMatchObject({ status: "DISMISSED", closeMethod: "SCREEN_ONLY", outcome: "FALSE_ALARM", outcomeBy: s2.primary.id, timerPhase: null });
      expect(await callsOf(falseAlarm.id)).toHaveLength(0);

      const s3 = await setup();
      const call = await makeIncident(s3.recipient.id);
      const res3 = await post(call.id, s3.primary, action("CALL_119"));
      expect(res3.status, res3.raw).toBe(200);
      expect(res3.body.data).toMatchObject({ status: "RESOLVED", action: { actionType: "CALL_119" } });
      expect(await incidentOf(call.id)).toMatchObject({ status: "RESOLVED", closeMethod: "CALL_119" });
      const calls = await callsOf(call.id);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ trigger: "MANUAL" });
      expect(calls[0]!.acceptedAt).not.toBeNull();
    });

    it("2차로 넘어간 뒤에도 1차 담당자가 조치할 수 있고, 2차 담당자도 할 수 있다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, { status: "NOTIFYING_2ND", currentStep: 2 });
      expect((await post(incident.id, s.primary, action("ON_SITE"))).status).toBe(200);
      const s2 = await setup();
      const incident2 = await makeIncident(s2.recipient.id, { status: "NOTIFYING_2ND", currentStep: 2 });
      expect((await post(incident2.id, s2.secondary, action("ON_SITE"))).status).toBe(200);
    });

    it("ESCALATED_119: 현장 대응과 오탐은 둘 다 RESOLVED(오탐이면 결과 분류 오탐을 미리 채움), 119 신고는 403이다", async () => {
      const s = await setup();
      const a = await makeIncident(s.recipient.id, { status: "ESCALATED_119", timerPhase: "CALL_RETRY" });
      const res = await post(a.id, s.primary, action("ON_SITE"));
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data.status).toBe("RESOLVED");
      expect(await incidentOf(a.id)).toMatchObject({ status: "RESOLVED", timerPhase: null, outcome: null });

      const s2 = await setup();
      const b = await makeIncident(s2.recipient.id, { status: "ESCALATED_119" });
      const res2 = await post(b.id, s2.primary, action("FALSE_ALARM", { closeMethod: "PHONE" }));
      expect(res2.status, res2.raw).toBe(200);
      expect(res2.body.data.status).toBe("RESOLVED");
      expect(await incidentOf(b.id)).toMatchObject({ status: "RESOLVED", outcome: "FALSE_ALARM" });

      const s3 = await setup();
      const c = await makeIncident(s3.recipient.id, { status: "ESCALATED_119" });
      const res3 = await post(c.id, s3.primary, action("CALL_119"));
      expect(res3.status).toBe(403);
      expect(res3.body.error?.code).toBe("INCIDENT_ACTION_NOT_ALLOWED");
      expect(await actionsOf(c.id)).toHaveLength(0);
      expect((await incidentOf(c.id)).status).toBe("ESCALATED_119");
    });

    it("RECOVERY_PENDING: 확인하고 끝내기(VISIT은 현장 대응, PHONE·SCREEN_ONLY는 오탐)와 119 신고를 받고, 어긋난 조합은 400이다", async () => {
      const s = await setup();
      const make = (w: World) => makeIncident(w.recipient.id, { status: "RECOVERY_PENDING", timerPhase: "RECOVERY_RENOTICE" });
      const visit = await make(s);
      const res = await post(visit.id, s.primary, action("ON_SITE", { closeMethod: "VISIT" }));
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data.status).toBe("RESOLVED");
      expect(await incidentOf(visit.id)).toMatchObject({ timerPhase: null, closeMethod: "VISIT" });

      const s2 = await setup();
      const phone = await make(s2);
      const res2 = await post(phone.id, s2.primary, action("FALSE_ALARM", { closeMethod: "PHONE" }));
      expect(res2.body.data.status).toBe("DISMISSED");
      expect(await incidentOf(phone.id)).toMatchObject({ outcome: "FALSE_ALARM", closeMethod: "PHONE" });

      const s3 = await setup();
      const wrong = await make(s3);
      for (const body of [action("ON_SITE", { closeMethod: "PHONE" }), action("FALSE_ALARM", { closeMethod: "VISIT" })]) {
        const bad = await post(wrong.id, s3.primary, body);
        expect(bad.status).toBe(400);
        expect(bad.body.error?.code).toBe("VALIDATION_FAILED");
      }
      expect(await actionsOf(wrong.id)).toHaveLength(0);
      expect((await incidentOf(wrong.id)).status).toBe("RECOVERY_PENDING");

      const s4 = await setup();
      const call = await make(s4);
      expect((await post(call.id, s4.primary, action("CALL_119"))).body.data.status).toBe("RESOLVED");
      expect(await callsOf(call.id)).toHaveLength(1);
    });
  });

  describe("체인 정지와 타이머 (완료 조건 1·2)", () => {
    it("조치를 저장한 뒤에 도착한 타이머 메시지는 2차 알림이나 119를 보내지 않는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, { dueInSec: -5 });
      const timer = { step: 1 as const, phase: "READ" as const, dueAt: incident.timerDueAt! };
      expect((await post(incident.id, s.primary, action("ON_SITE"))).status).toBe(200);

      // 타이머 메시지가 뒤늦게 도착(지난 타이머), 주기 점검이 마감 지난 사건을 다시 훑음(다음 동작 없음) 모두 아무것도 하지 않는다.
      expect(await outbox.transaction((ctx) => runEscalationPhase(ctx, registry(), { incidentId: incident.id, timer }))).toEqual({ kind: "DISCARDED", reason: "NO_PHASE" });
      expect(await outbox.transaction((ctx) => runEscalationPhase(ctx, registry(), { incidentId: incident.id }))).toEqual({ kind: "DISCARDED", reason: "NO_PHASE" });
      expect(await incidentOf(incident.id)).toMatchObject({ status: "RESOLVED", currentStep: 1, timerPhase: null });
      expect(await step2Notifications(incident.id)).toHaveLength(0);
      expect(await callsOf(incident.id)).toHaveLength(0);
    });

    it("2단계 타이머 예약 실패 처리가 사건을 확인한 뒤 119를 부르기 전에 1차가 현장 대응을 저장해도 119가 나가지 않는다(#291 경합 재현)", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, { status: "NOTIFYING_2ND", currentStep: 2, dueInSec: 30 });
      const sentBefore = fake119.attemptCount;
      let actionStatus = 0;
      const hook = createTimerScheduleFailureHook({
        config,
        logger: logger(),
        escalateTo119: async (out, target) => {
          // 확인 트랜잭션은 커밋됐고(`NEEDS_119`), 119를 부르기 직전에 1차의 현장 대응이 저장됩니다.
          actionStatus = (await post(target.id, s.primary, action("ON_SITE"))).status;
          return emergency().report(out, { incidentId: target.id, trigger: "NO_RESPONSE" });
        },
      });
      await outbox.transaction((ctx) =>
        enqueueEscalationTimer(ctx, { incidentId: incident.id, traceId: incident.traceId, step: 2, phase: "READ", dueAt: incident.timerDueAt!, delaySec: config.alert.read_timeout_sec }),
      );
      const [row] = (await db.select().from(outboxMessages)).filter((r) => r.messageType === "ESCALATION_TIMER" && (r.envelope as QueueMessage).incidentId === incident.id);
      await hook.handle(row!.envelope as QueueMessage, outbox);

      expect(actionStatus).toBe(200);
      expect(await incidentOf(incident.id)).toMatchObject({ status: "RESOLVED", closeMethod: "VISIT" });
      expect(await callsOf(incident.id)).toHaveLength(0);
      expect(fake119.attemptCount).toBe(sentBefore);
    });

    it("타이머가 먼저 2차로 넘긴 뒤에 1차 담당자의 조치가 와도 저장되고, 이미 간 2차 알림은 한 번뿐이다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, { dueInSec: -5 });
      const timer = { step: 1 as const, phase: "READ" as const, dueAt: incident.timerDueAt! };
      expect(await outbox.transaction((ctx) => runEscalationPhase(ctx, registry(), { incidentId: incident.id, timer }))).toMatchObject({ kind: "ADVANCED" });
      expect(await incidentOf(incident.id)).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2 });
      expect((await post(incident.id, s.primary, action("ON_SITE"))).status).toBe(200);
      expect(await incidentOf(incident.id)).toMatchObject({ status: "RESOLVED", currentStep: 2, timerPhase: null, timerDueAt: null });
      // 같은 타이머 메시지가 다시 와도(SQS 중복) 더 이어지지 않는다.
      expect(await outbox.transaction((ctx) => runEscalationPhase(ctx, registry(), { incidentId: incident.id, timer }))).toMatchObject({ kind: "DISCARDED" });
      expect((await step2Notifications(incident.id)).filter((n) => n.userId === s.secondary.id)).toHaveLength(1);
    });

    it("조치 저장과 다음 단계 타이머가 동시에 처리돼도 결과가 하나로만 남는다(여러 번 겹쳐 시도)", async () => {
      for (let round = 0; round < 8; round += 1) {
        const s = await setup();
        const incident = await makeIncident(s.recipient.id, { dueInSec: -5 });
        const timer = { step: 1 as const, phase: "READ" as const, dueAt: incident.timerDueAt! };
        const [saved, ran] = await Promise.all([
          post(incident.id, s.primary, action("ON_SITE")),
          outbox.transaction((ctx) => runEscalationPhase(ctx, registry(), { incidentId: incident.id, timer })),
        ]);
        // 어느 쪽이 먼저든 조치는 저장되고(타이머가 먼저 2차로 넘겼어도 1차의 조치가 받아짐), 사건은 한 번만 끝난다.
        expect(saved.status, `${round}: ${saved.raw}`).toBe(200);
        expect(await actionsOf(incident.id)).toHaveLength(1);
        const row = await incidentOf(incident.id);
        expect(row).toMatchObject({ status: "RESOLVED", timerPhase: null, timerDueAt: null });
        expect(await callsOf(incident.id)).toHaveLength(0);
        // 조치가 먼저였으면 2차로 넘어가지 않았고(2차 알림 없음), 타이머가 먼저였으면 2차 알림이 1건(두 번 가지 않음)입니다.
        const second = await step2Notifications(incident.id);
        if (ran.kind === "ADVANCED") {
          expect(row.currentStep).toBe(2);
          expect(second.length).toBeGreaterThanOrEqual(1);
          expect(second.filter((n) => n.userId === s.secondary.id)).toHaveLength(1);
        } else {
          expect(row.currentStep).toBe(1);
          expect(second).toHaveLength(0);
        }
      }
    });

    it("조치한 사람의 체인 알림은 ACTED가 되고, 다른 사람의 알림·발송 실패한 알림은 그대로다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, { status: "NOTIFYING_2ND", currentStep: 2 });
      const mine = await stepNotification(incident.id, s.primary.id, 1, "READ");
      const mineDelivered = await stepNotification(incident.id, s.primary.id, 2, "DELIVERED");
      const mineFailed = await stepNotification(incident.id, s.primary.id, 2, "FAILED");
      const theirs = await stepNotification(incident.id, s.secondary.id, 2, "READ");
      expect((await post(incident.id, s.primary, action("ON_SITE"))).status).toBe(200);
      const statusOf = async (id: string) => (await db.select().from(notifications).where(eq(notifications.id, id)))[0]!.status;
      expect(await statusOf(mine.id)).toBe("ACTED");
      expect(await statusOf(mineDelivered.id)).toBe("ACTED");
      expect(await statusOf(mineFailed.id)).toBe("FAILED");
      expect(await statusOf(theirs.id)).toBe("READ");
      const events = await db.select().from(notificationEvents).where(eq(notificationEvents.notificationId, mine.id));
      expect(events.filter((e) => e.status === "ACTED")).toHaveLength(1);
    });

    it("조치를 저장하면 INCIDENT_UPDATED를 보내고 종료 후처리 자리(afterClose)를 한 번 부른다. 사건 이력은 따로 남기지 않는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      updated.mockClear();
      closed.length = 0;
      const eventsBefore = await db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, incident.id));
      const body = action("ON_SITE");
      expect((await post(incident.id, s.primary, body)).status).toBe(200);
      expect(updated).toHaveBeenCalledTimes(1);
      expect(updated.mock.calls[0]![0]).toMatchObject({ incidentId: incident.id, recipientId: s.recipient.id, status: "RESOLVED", isNew: false });
      expect(closed).toHaveLength(1);
      expect(closed[0]).toMatchObject({ incidentId: incident.id, actedBy: s.primary.id, fromStatus: "NOTIFYING_1ST", toStatus: "RESOLVED", closeMethod: "VISIT" });
      expect(await db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, incident.id))).toHaveLength(eventsBefore.length);
      // 같은 요청 ID로 다시 보내면 다시 부르지 않는다.
      expect((await post(incident.id, s.primary, body)).status).toBe(200);
      expect(updated).toHaveBeenCalledTimes(1);
      expect(closed).toHaveLength(1);
    });

    it("사건을 끝낸 조치는 같은 트랜잭션에 종료 후처리 메시지(INCIDENT_CLOSED)를 긴급 큐에 1건 넣고, 같은 요청 ID로 다시 보내도 늘지 않는다 (#134)", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      const body = action("FALSE_ALARM", { closeMethod: "PHONE" });
      expect((await post(incident.id, s.primary, body)).status).toBe(200);
      expect((await post(incident.id, s.primary, body)).status).toBe(200);
      const rows = await outboxOf(incident.id, "INCIDENT_CLOSED");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ queue: "EMERGENCY", envelope: { idempotencyKey: `INCIDENT_CLOSED:${incident.id}`, payload: { incidentId: incident.id } } });
      // 오탐(DISMISSED)으로 끝낸 사건에는 사건 보고서 작업을 넣지 않는다(종료 후처리가 상태를 보고 정함).
      expect(await outboxOf(incident.id, "REPORT_GENERATE")).toHaveLength(0);
    });
  });

  describe("멱등과 오류 (완료 조건 3·4)", () => {
    it("같은 요청 ID로 두 번 보내도 조치는 1건이고 처음 결과가 돌아온다(동시에 보내도 1건)", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      const body = action("ON_SITE", { memo: MEMO_PLAIN });
      const first = await post(incident.id, s.primary, body);
      const second = await post(incident.id, s.primary, { ...body, memo: "다른 메모" });
      expect(first.status).toBe(200);
      expect(second.status, second.raw).toBe(200);
      expect(second.body.data.action).toEqual(first.body.data.action);
      expect(await actionsOf(incident.id)).toHaveLength(1);
      expect((await actionsOf(incident.id))[0]!.memo).toBe(MEMO_PLAIN);

      const s2 = await setup();
      const incident2 = await makeIncident(s2.recipient.id);
      const body2 = action("FALSE_ALARM");
      const both = await Promise.all([post(incident2.id, s2.primary, body2), post(incident2.id, s2.primary, body2)]);
      expect(both.map((r) => r.status)).toEqual([200, 200]);
      expect(both[0]!.body.data.action.id).toBe(both[1]!.body.data.action.id);
      expect(await actionsOf(incident2.id)).toHaveLength(1);
    });

    it("다른 사람이나 다른 사건이 쓴 요청 ID는 처음 결과를 내주지 않고 400이다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      const body = action("ON_SITE");
      expect((await post(incident.id, s.primary, body)).status).toBe(200);
      const byOther = await post(incident.id, s.secondary, body);
      expect(byOther.status).toBe(400);
      expect(byOther.body.error?.code).toBe("VALIDATION_FAILED");
      expect(byOther.raw).not.toContain(s.primary.id);
      const s2 = await setup();
      const another = await makeIncident(s2.recipient.id);
      expect((await post(another.id, s2.primary, body)).status).toBe(400);
      expect(await actionsOf(another.id)).toHaveLength(0);
    });

    it("끝난 사건에 조치하면 409이고 현재 상태를 준다(이미 저장된 조치는 바뀌지 않는다)", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      expect((await post(incident.id, s.primary, action("FALSE_ALARM"))).status).toBe(200);
      const late = await post(incident.id, s.secondary, action("ON_SITE"));
      expect(late.status).toBe(409);
      expect(late.body.error).toMatchObject({ code: "INCIDENT_ALREADY_CLOSED", details: { status: "DISMISSED" } });
      expect(await actionsOf(incident.id)).toHaveLength(1);
      expect(await incidentOf(incident.id)).toMatchObject({ status: "DISMISSED", closedBy: s.primary.id });

      const s2 = await setup();
      const onSite = await makeIncident(s2.recipient.id);
      expect((await post(onSite.id, s2.primary, action("ON_SITE"))).status).toBe(200);
      const lower = await post(onSite.id, s2.secondary, action("FALSE_ALARM"));
      expect(lower.status).toBe(409);
      expect(lower.body.error?.details).toEqual({ status: "RESOLVED" });
      expect(await actionsOf(onSite.id)).toHaveLength(1);
    });

    it("순서 없는 배정은 403, 배정 없는 담당자는 없는 사건과 같은 404이고, 보호자·관리자는 AUTH_ROLE_FORBIDDEN 403이며, 아무것도 저장되지 않는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      const social = await post(incident.id, s.social, action("ON_SITE"));
      expect([social.status, social.body.error?.code]).toEqual([403, "INCIDENT_ACTION_NOT_ALLOWED"]);
      const outsider = await post(incident.id, s.outsider, action("ON_SITE"));
      expect([outsider.status, outsider.body.error?.code]).toEqual([404, "RESOURCE_NOT_FOUND"]);
      for (const role of ["GUARDIAN", "ADMIN"] as const) {
        const user = await makeUser(role);
        const res = await post(incident.id, user, action("ON_SITE"));
        expect(res.status).toBe(403);
        expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      }
      expect(await actionsOf(incident.id)).toHaveLength(0);
      expect(await incidentOf(incident.id)).toMatchObject({ status: "NOTIFYING_1ST", timerPhase: "READ" });
    });

    it("없는 사건은 404, 토큰이 없으면 401이다", async () => {
      const s = await setup();
      expect((await post(randomUUID(), s.primary, action("ON_SITE"))).status).toBe(404);
      expect((await request("POST", `/incidents/${randomUUID()}/actions`, null, action("ON_SITE"))).status).toBe(401);
    });

    it("종료 수단 없이 보낸 오탐·현장 대응은 400이고, 119 신고·낙상 체인 전환에 종료 수단을 보내거나 메모가 200자를 넘어도 400이다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      const noMethod = (actionType: ActionType) => ({ clientRequestId: randomUUID(), actionType });
      for (const body of [
        noMethod("ON_SITE"),
        noMethod("FALSE_ALARM"),
        { clientRequestId: randomUUID(), actionType: "CALL_119", closeMethod: "PHONE" },
        action("ON_SITE", { memo: "가".repeat(201) }),
        { actionType: "ON_SITE", closeMethod: "VISIT" },
        { clientRequestId: randomUUID(), actionType: "ESCALATE_CHAIN", closeMethod: "PHONE" },
        { clientRequestId: randomUUID(), actionType: "ESCALATE_UP", closeMethod: "PHONE" },
      ]) {
        const res = await post(incident.id, s.primary, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(res.body.error?.code).toBe("VALIDATION_FAILED");
      }
      expect(await actionsOf(incident.id)).toHaveLength(0);
      expect((await incidentOf(incident.id)).status).toBe("NOTIFYING_1ST");
      expect((await post(incident.id, s.primary, action("ON_SITE", { memo: "가".repeat(200) }))).status).toBe(200);
    });
  });

  describe("조치의 우선순위 (완료 조건 5·6)", () => {
    it("현장 대응으로 끝낸 사건에서 대응 중에 119를 누르면 조치가 119 신고로 바뀌고 모의 119 접수가 1건 생긴다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      expect((await post(incident.id, s.primary, action("ON_SITE"))).status).toBe(200);
      expect(await callsOf(incident.id)).toHaveLength(0);
      await rewind(incident.id, AFTER_CLOSE - 1);

      const res = await post(incident.id, s.secondary, action("CALL_119"));
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data).toMatchObject({ status: "RESOLVED", action: { actionType: "CALL_119", actedBy: s.secondary.id } });
      const calls = await callsOf(incident.id);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ trigger: "MANUAL" });
      const row = await incidentOf(incident.id);
      expect(row).toMatchObject({ status: "RESOLVED", closeMethod: "CALL_119", closedBy: s.primary.id });
      const view = await detail(incident.id, s.primary);
      expect(IncidentDetail.parse(view.body.data).action).toMatchObject({ actionType: "CALL_119", actedBy: s.secondary.id });

      // 이미 119 신고이면 같은 순위라 409이고 접수도 늘지 않는다. 낮은 조치도 409다.
      expect((await post(incident.id, s.primary, action("CALL_119"))).status).toBe(409);
      expect((await post(incident.id, s.primary, action("ON_SITE"))).status).toBe(409);
      expect(await callsOf(incident.id)).toHaveLength(1);
    });

    it("대응 중 시간이 지난 현장 대응 사건의 119 신고는 409다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      expect((await post(incident.id, s.primary, action("ON_SITE"))).status).toBe(200);
      await rewind(incident.id, AFTER_CLOSE + 1);
      const res = await post(incident.id, s.secondary, action("CALL_119"));
      expect(res.status).toBe(409);
      expect(res.body.error?.details).toEqual({ status: "RESOLVED" });
      expect(await callsOf(incident.id)).toHaveLength(0);
    });

    it("이미 자동 119가 접수된 사건을 현장 대응으로 끝낸 뒤 119를 눌러도 접수는 1건이다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, { status: "ESCALATED_119" });
      expect((await post(incident.id, s.primary, action("ON_SITE"))).status).toBe(200);
      await db.insert(emergencyCalls).values({ incidentId: incident.id, trigger: "NO_RESPONSE", payloadEnc: await cipher.encrypt("emergency_call", "{}"), acceptedAt: new Date(), result: "ACCEPTED" });
      expect((await post(incident.id, s.secondary, action("CALL_119"))).status).toBe(200);
      const calls = await callsOf(incident.id);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.trigger).toBe("NO_RESPONSE");
    });

    it(`오탐으로 끝낸 지 ${REOPEN - 1}분에 119를 누르면 RESOLVED와 119 신고가 되고(결과 분류 자동 기록은 비움), ${REOPEN + 1}분에 누르면 409다`, async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      expect((await post(incident.id, s.primary, action("FALSE_ALARM", { closeMethod: "PHONE" }))).status).toBe(200);
      expect((await incidentOf(incident.id)).outcome).toBe("FALSE_ALARM");
      await rewind(incident.id, REOPEN - 1);

      const view = await detail(incident.id, s.secondary);
      expect(view.body.data.myPermissions).toMatchObject({ canAct: true, view: "RECORD" });
      expect(view.body.data.myPermissions.call119Until).not.toBeNull();
      const res = await post(incident.id, s.secondary, action("CALL_119"));
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data).toMatchObject({ status: "RESOLVED", action: { actionType: "CALL_119" } });
      expect(await incidentOf(incident.id)).toMatchObject({ status: "RESOLVED", closeMethod: "CALL_119", closedBy: s.secondary.id, outcome: null, outcomeBy: null });
      expect(await callsOf(incident.id)).toHaveLength(1);
      // 119 신고로 바뀐 사건은 대응 중이 되어 주소가 열린다(조회 판단이 같은 조치 행을 읽음).
      const after = await detail(incident.id, s.secondary);
      expect(after.body.data.myPermissions).toMatchObject({ view: "RESPONSE", canAct: true, call119Until: null });
      expect(after.body.data.recipient.addressDetail).toBe(ADDRESS_PLAIN);
      expect(closed.at(-1)).toMatchObject({ incidentId: incident.id, fromStatus: "DISMISSED", toStatus: "RESOLVED", actionType: "CALL_119" });
      // 오탐 뒤 119 신고로 RESOLVED가 된 낙상 사건은 사건 보고서 작업을 1건 넣는다(#134). 앞의 종료 후처리는 DISMISSED라 넣지 않았을 수 있음.
      const reports = await outboxOf(incident.id, "REPORT_GENERATE");
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ queue: "REPORT", envelope: { payload: { reportType: "INCIDENT", incidentId: incident.id, revision: 1 } } });

      const s2 = await setup();
      const late = await makeIncident(s2.recipient.id);
      expect((await post(late.id, s2.primary, action("FALSE_ALARM"))).status).toBe(200);
      await rewind(late.id, REOPEN + 1);
      const view2 = await detail(late.id, s2.secondary);
      expect(view2.body.data.myPermissions).toMatchObject({ canAct: false, call119Until: null });
      const res2 = await post(late.id, s2.secondary, action("CALL_119"));
      expect(res2.status).toBe(409);
      expect(res2.body.error).toMatchObject({ code: "INCIDENT_ALREADY_CLOSED", details: { status: "DISMISSED" } });
      expect(await callsOf(late.id)).toHaveLength(0);
      expect(await actionsOf(late.id)).toHaveLength(1);
    });

    it("오탐을 누른 본인은 시간 안이어도 119 신고로 바꿀 수 없다(열람 판단과 같음). 사람이 사유를 고른 결과 분류는 비우지 않는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      expect((await post(incident.id, s.primary, action("FALSE_ALARM"))).status).toBe(200);
      expect((await post(incident.id, s.primary, action("CALL_119"))).status).toBe(409);
      await db.update(incidents).set({ falseAlarmReason: "SIT_OR_LIE" }).where(eq(incidents.id, incident.id));
      expect((await post(incident.id, s.secondary, action("CALL_119"))).status).toBe(200);
      expect(await incidentOf(incident.id)).toMatchObject({ outcome: "FALSE_ALARM", falseAlarmReason: "SIT_OR_LIE" });
    });

    it("오탐 뒤 현장 대응·오탐은 시간 안이어도 409다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      expect((await post(incident.id, s.primary, action("FALSE_ALARM"))).status).toBe(200);
      expect((await post(incident.id, s.secondary, action("ON_SITE"))).status).toBe(409);
      expect((await post(incident.id, s.secondary, action("FALSE_ALARM"))).status).toBe(409);
    });
  });

  describe("119 접수 실패와 재시도", () => {
    it("119 접수 함수가 던지면 500이고 조치는 저장돼 있으며, 같은 요청 ID로 다시 보내면 접수가 이어진다", async () => {
      const real = emergency();
      let failNext = true;
      const flaky: EmergencyCall = {
        report: async (box, request) => {
          if (failNext) {
            failNext = false;
            throw new Error("일시 오류");
          }
          return real.report(box, request);
        },
        retryAcceptance: (box, request) => real.retryAcceptance(box, request),
        notifyRecovered: (box, request) => real.notifyRecovered(box, request),
      };
      const flakyApp = await makeApp({ emergencyCall: flaky });
      try {
        const s = await setup();
        const incident = await makeIncident(s.recipient.id);
        const body = action("CALL_119");
        const first = await request("POST", `/incidents/${incident.id}/actions`, asToken(s.primary), body, flakyApp);
        expect(first.status).toBe(500);
        expect(await actionsOf(incident.id)).toHaveLength(1);
        expect(await callsOf(incident.id)).toHaveLength(0);
        const retry = await request("POST", `/incidents/${incident.id}/actions`, asToken(s.primary), body, flakyApp);
        expect(retry.status, retry.raw).toBe(200);
        expect(retry.body.data.action.actionType).toBe("CALL_119");
        expect(await actionsOf(incident.id)).toHaveLength(1);
        expect(await callsOf(incident.id)).toHaveLength(1);
      } finally {
        await flakyApp.close();
      }
    });

    // 담당자 119 신고의 접수가 끝나지 않은 채 남지 않게 합니다(#292). 호출이 끝난 기록(`FAILED`)의 `sent_at`은 방금이라 호출 중으로 보이므로,
    // "웹훅이 회복된 뒤 시간이 지난" 재전송은 `sent_at`을 호출 중 시간(inFlightSec) 밖으로 돌려 만듭니다.
    const ageSentAt = (incidentId: string, sec: number) =>
      db.execute(sql`UPDATE emergency_calls SET sent_at = now() - make_interval(secs => ${sec}) WHERE incident_id = ${incidentId}`);
    const IN_FLIGHT_SEC = emergencyCallPolicyFromConfig(config).visibilitySec + emergencyCallPolicyFromConfig(config).timeoutSec;

    it("웹훅이 3번 모두 실패한 119 신고를 웹훅이 회복된 뒤 같은 요청 ID로 다시 보내면 접수 기록이 ACCEPTED가 되고 웹훅 성공은 1번이다", async () => {
      const fastApp = await makeApp({ emergencyCall: emergency({ fast: true }) });
      try {
        const s = await setup();
        const incident = await makeIncident(s.recipient.id);
        const body = action("CALL_119");
        fake119.setSteps([], { status: 500 });
        const first = await request("POST", `/incidents/${incident.id}/actions`, asToken(s.primary), body, fastApp);
        expect(first.status, first.raw).toBe(200);
        expect(first.body.data.status).toBe("RESOLVED");
        expect(fake119.attemptCount).toBe(3);
        expect((await callsOf(incident.id))[0]).toMatchObject({ result: "FAILED:HTTP_500", acceptedAt: null });
        // 웹훅 회복 뒤 재전송
        fake119.setSteps([], "OK");
        await ageSentAt(incident.id, IN_FLIGHT_SEC + 5);
        const retry = await request("POST", `/incidents/${incident.id}/actions`, asToken(s.primary), body, fastApp);
        expect(retry.status, retry.raw).toBe(200);
        // 응답 형식은 그대로입니다: 처음 조치와 지금 사건 상태
        expect(retry.body.data).toEqual(first.body.data);
        expect(fake119.attemptCount).toBe(1);
        expect(fake119.sent).toHaveLength(1);
        const calls = await callsOf(incident.id);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({ result: "ACCEPTED" });
        expect(calls[0]!.acceptedAt).not.toBeNull();
        expect(await actionsOf(incident.id)).toHaveLength(1);
      } finally {
        fake119.setSteps([], "OK");
        await fastApp.close();
      }
    });

    it("접수 기록만 남고 호출 전에 끊긴 119 신고(sent_at·accepted_at 없음)를 같은 요청 ID로 다시 보내면 접수된다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      const body = action("CALL_119");
      // 접수 기록만 커밋되고 호출 전에 멈춘 상태를 만듭니다: 조치 저장 + 접수 기록(가)까지 하고 호출(나)은 하지 않습니다.
      const real = emergency();
      const cutOff: EmergencyCall = {
        report: async (box, request) => {
          await box.transaction(async ({ tx }) => {
            await tx.insert(emergencyCalls).values({ incidentId: request.incidentId, trigger: "MANUAL", payloadEnc: "x" });
          });
          return { kind: "NO_CHANGE", reason: "NO_RECORD" };
        },
        retryAcceptance: (box, request) => real.retryAcceptance(box, request),
        notifyRecovered: (box, request) => real.notifyRecovered(box, request),
      };
      const cutApp = await makeApp({ emergencyCall: cutOff });
      try {
        expect((await request("POST", `/incidents/${incident.id}/actions`, asToken(s.primary), body, cutApp)).status).toBe(200);
      } finally {
        await cutApp.close();
      }
      expect((await callsOf(incident.id))[0]).toMatchObject({ sentAt: null, acceptedAt: null });
      fake119.setSteps([], "OK");
      const retry = await post(incident.id, s.primary, body);
      expect(retry.status, retry.raw).toBe(200);
      expect(fake119.sent).toHaveLength(1);
      expect((await callsOf(incident.id))[0]).toMatchObject({ result: "ACCEPTED" });
    });

    it("이미 접수된 사건에 같은 요청 ID를 다시 보내면 웹훅 호출이 늘지 않는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      const body = action("CALL_119");
      fake119.setSteps([], "OK");
      expect((await post(incident.id, s.primary, body)).status).toBe(200);
      expect(fake119.attemptCount).toBe(1);
      expect((await post(incident.id, s.primary, body)).status).toBe(200);
      expect(fake119.attemptCount).toBe(1);
      expect(await callsOf(incident.id)).toHaveLength(1);
    });

    it("첫 요청의 호출이 아직 진행 중(sent_at이 inFlightSec 안)이면 재전송은 호출하지 않는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      const body = action("CALL_119");
      const real = emergency();
      const cutOff: EmergencyCall = {
        report: async (box, request) => {
          await box.transaction(async ({ tx }) => {
            await tx.insert(emergencyCalls).values({ incidentId: request.incidentId, trigger: "MANUAL", payloadEnc: "x", sentAt: sql`now()` as unknown as Date });
          });
          return { kind: "NO_CHANGE", reason: "NO_RECORD" };
        },
        retryAcceptance: (box, request) => real.retryAcceptance(box, request),
        notifyRecovered: (box, request) => real.notifyRecovered(box, request),
      };
      const cutApp = await makeApp({ emergencyCall: cutOff });
      try {
        expect((await request("POST", `/incidents/${incident.id}/actions`, asToken(s.primary), body, cutApp)).status).toBe(200);
      } finally {
        await cutApp.close();
      }
      fake119.setSteps([], "OK");
      expect((await post(incident.id, s.primary, body)).status).toBe(200);
      expect(fake119.attemptCount).toBe(0);
      expect((await callsOf(incident.id))[0]).toMatchObject({ acceptedAt: null });
    });

    // #292 독립 검토 important 1: 자동 119가 실패한 뒤 담당자가 조치로 닫은 사건은 접수 재시도 대상이 아닙니다(F-INC-03 완료 조건 1, 주기 점검 "종료된 사건: 대상이 아님").
    /** 2차 진행 중 사건에 무응답 자동 119를 불러 웹훅 3번 실패로 끝냅니다(`ESCALATED_119`, `CALL_RETRY`, 기록 `FAILED:HTTP_500`). */
    async function failedAuto119(recipientId: string) {
      const incident = await makeIncident(recipientId, { status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "RECHECK" });
      fake119.setSteps([], { status: 500 });
      const result = await emergency({ fast: true }).report(outbox, { incidentId: incident.id, trigger: "NO_RESPONSE" });
      expect(result).toMatchObject({ kind: "FAILED" });
      expect(await incidentOf(incident.id)).toMatchObject({ status: "ESCALATED_119", timerPhase: "CALL_RETRY" });
      return incident;
    }

    it.each([
      ["FALSE_ALARM", { closeMethod: "PHONE" }],
      ["ON_SITE", {}],
    ] as const)("자동 119가 실패한 뒤 %s로 닫은 사건은 접수되지 않은 기록 조회에 없고, 접수를 다시 시도해도 웹훅을 부르지 않는다", async (actionType, extra) => {
      const s = await setup();
      const incident = await failedAuto119(s.recipient.id);
      const res = await post(incident.id, s.primary, action(actionType, extra));
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data.status).toBe("RESOLVED");
      await ageSentAt(incident.id, IN_FLIGHT_SEC + 10);
      fake119.setSteps([], "OK");
      try {
        expect(await listUnacceptedEmergencyCalls(db, emergencyCallPolicyFromConfig(config))).not.toContain(incident.id);
        expect(await emergency().retryAcceptance(outbox, { incidentId: incident.id })).toEqual({ kind: "NO_CHANGE", reason: "CLOSED" });
        expect(fake119.attemptCount).toBe(0);
        expect((await callsOf(incident.id))[0]).toMatchObject({ acceptedAt: null, result: "FAILED:HTTP_500" });
      } finally {
        fake119.setSteps([], "OK");
      }
    });

    it("자동 119가 실패한 뒤 현장 대응으로 닫은 사건이라도 대응 중에 담당자가 119 신고를 누르면 접수를 이어 간다", async () => {
      const s = await setup();
      const incident = await failedAuto119(s.recipient.id);
      expect((await post(incident.id, s.primary, action("ON_SITE"))).status).toBe(200);
      await ageSentAt(incident.id, IN_FLIGHT_SEC + 10);
      fake119.setSteps([], "OK");
      const res = await post(incident.id, s.primary, action("CALL_119"));
      expect(res.status, res.raw).toBe(200);
      expect(fake119.attemptCount).toBe(1);
      expect((await callsOf(incident.id))[0]).toMatchObject({ result: "ACCEPTED" });
      expect(await listUnacceptedEmergencyCalls(db, emergencyCallPolicyFromConfig(config))).not.toContain(incident.id);
    });

    it("119 접수 함수가 꺼져 있어도(암호화 키 없음) 조치는 저장하고 접수하지 못한 사실을 오류 로그에 남긴다", async () => {
      const bare = await makeApp({ emergencyCall: null });
      try {
        const s = await setup();
        const incident = await makeIncident(s.recipient.id);
        lines.length = 0;
        const res = await request("POST", `/incidents/${incident.id}/actions`, asToken(s.primary), action("CALL_119"), bare);
        expect(res.status, res.raw).toBe(200);
        expect(await callsOf(incident.id)).toHaveLength(0);
        expect(lines.some((line) => line.includes("119 접수 함수가 켜져 있지 않아"))).toBe(true);
      } finally {
        await bare.close();
      }
    });
  });

  describe("조회와의 맞춤 (#130)", () => {
    it("현장 대응을 저장하면 상세가 대응 중(RESPONSE, 주소 열림, contactViewUntil)이고 조치·종료 정보가 나온다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      const saved = await post(incident.id, s.primary, action("ON_SITE", { closeMethod: "VISIT" }));
      const view = await detail(incident.id, s.secondary);
      expect(view.status, view.raw).toBe(200);
      const data = IncidentDetail.parse(view.body.data);
      expect(data.status).toBe("RESOLVED");
      expect(data.myPermissions).toMatchObject({ view: "RESPONSE", canAct: true, call119Until: null });
      expect(data.myPermissions.contactViewUntil).not.toBeNull();
      expect(new Date(data.myPermissions.contactViewUntil!).getTime()).toBeGreaterThan(Date.now() + (AFTER_CLOSE - 1) * 60_000);
      expect(data.action).toMatchObject({ id: saved.body.data.action.id, actionType: "ON_SITE", actedBy: s.primary.id });
      expect(data.close).toMatchObject({ closeMethod: "VISIT", closedBy: s.primary.id });
      expect(data.chain).toMatchObject({ timer: null, dueAt: null });
      expect(data.recipient.addressDetail).toBe(ADDRESS_PLAIN);
    });

    it("오탐을 저장하면 상세가 바로 사건 기록(RECORD, 주소 없음)이고, 다른 1·2차에게만 call119Until이 나온다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      expect((await post(incident.id, s.primary, action("FALSE_ALARM"))).status).toBe(200);
      const mine = await detail(incident.id, s.primary);
      expect(mine.body.data.myPermissions).toMatchObject({ view: "RECORD", canAct: false, contactViewUntil: null, call119Until: null });
      expect(mine.body.data.recipient).not.toHaveProperty("addressDetail");
      const theirs = await detail(incident.id, s.secondary);
      expect(theirs.body.data.myPermissions).toMatchObject({ view: "RECORD", canAct: true, contactViewUntil: null });
      const until = new Date(theirs.body.data.myPermissions.call119Until).getTime();
      expect(until).toBeGreaterThan(Date.now() + (REOPEN - 1) * 60_000);
      expect(until).toBeLessThanOrEqual(Date.now() + REOPEN * 60_000);
      expect(theirs.body.data.recipient).not.toHaveProperty("addressDetail");
    });
  });

  describe("감사 로그 (완료 조건 7)", () => {
    it("조치 1건마다 감사 로그가 1줄 생기고 이름·주소·메모가 들어가지 않는다. 같은 요청 ID 재전송은 줄을 늘리지 않는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      const body = action("ON_SITE", { memo: MEMO_PLAIN });
      expect((await post(incident.id, s.primary, body)).status).toBe(200);
      expect((await post(incident.id, s.primary, body)).status).toBe(200);
      const rows = await auditRows(incident.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ action: "INCIDENT_ACTION_RECORDED", targetType: "INCIDENT", targetId: incident.id, actorId: s.primary.id, result: "SUCCESS" });
      const text = JSON.stringify(rows[0]);
      for (const secret of [RECIPIENT_NAME, ADDRESS_PLAIN, MEMO_PLAIN, "010-"]) {
        expect(text).not.toContain(secret);
      }
      expect(rows[0]!.detail).toMatchObject({ actionType: "ON_SITE", closeMethod: "VISIT", fromStatus: "NOTIFYING_1ST", toStatus: "RESOLVED", isOverride: false, hasMemo: true });

      // 대응 중의 119 신고로 조치가 바뀐 것도 한 줄이 더 생긴다(조치 2건 = 2줄).
      expect((await post(incident.id, s.secondary, action("CALL_119"))).status).toBe(200);
      expect(await auditRows(incident.id)).toHaveLength(2);
      // 거절된 요청(409·403·400)은 줄을 만들지 않는다.
      expect((await post(incident.id, s.primary, action("ON_SITE"))).status).toBe(409);
      expect((await post(incident.id, s.social, action("ON_SITE"))).status).toBe(403);
      expect(await auditRows(incident.id)).toHaveLength(2);
    });

    it("감사 로그 저장이 실패해도 조치 저장과 체인 정지는 그대로이고, 비상 기록(AUDIT_FALLBACK)이 1줄 남고 운영 알림 함수가 불린다", async () => {
      const failing: AuditLog = { record: async () => Promise.reject(new Error("감사 로그 저장소 장애")) } as unknown as AuditLog;
      const onFallback = vi.fn();
      const failApp = await makeApp({ auditLog: failing, onAuditFallback: onFallback });
      try {
        const s = await setup();
        const incident = await makeIncident(s.recipient.id);
        lines.length = 0;
        const res = await request("POST", `/incidents/${incident.id}/actions`, asToken(s.primary), action("ON_SITE", { memo: MEMO_PLAIN }), failApp);
        expect(res.status, res.raw).toBe(200);
        expect(await incidentOf(incident.id)).toMatchObject({ status: "RESOLVED", timerPhase: null });
        expect(await actionsOf(incident.id)).toHaveLength(1);
        expect(await auditRows(incident.id)).toHaveLength(0);
        const fallbackLines = lines.filter((line) => line.includes("AUDIT_FALLBACK"));
        expect(fallbackLines).toHaveLength(1);
        expect(fallbackLines[0]).toContain("INCIDENT_ACTION_RECORDED");
        for (const secret of [RECIPIENT_NAME, ADDRESS_PLAIN, MEMO_PLAIN, "감사 로그 저장소 장애"]) {
          expect(lines.join("\n")).not.toContain(secret);
        }
        expect(onFallback).toHaveBeenCalledTimes(1);
        expect(onFallback.mock.calls[0]![0]).toMatchObject({ targetId: incident.id, outcome: "FAILED" });
      } finally {
        await failApp.close();
      }
    });

    it("로그와 아웃박스에 이름·주소·메모가 남지 않는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      lines.length = 0;
      expect((await post(incident.id, s.primary, action("CALL_119", { memo: MEMO_PLAIN }))).status).toBe(200);
      const text = lines.join("\n");
      for (const secret of [RECIPIENT_NAME, ADDRESS_PLAIN, MEMO_PLAIN]) {
        expect(text).not.toContain(secret);
      }
      const box = await db.select().from(outboxMessages);
      expect(JSON.stringify(box)).not.toContain(MEMO_PLAIN);
    });
  });

  describe("누움 확인 사건의 응답 (#176, F-INC-08)", () => {
    /** 누움 확인 방식의 사건(1차 단계, 확인 마감이 아직 안 지남)과 연결된 보호자 한 명 */
    async function lyingWorld() {
      const s = await setup();
      const guardian = await makeUser("GUARDIAN");
      await db.insert(guardians).values({ recipientId: s.recipient.id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
      const incident = await makeIncident(s.recipient.id, {
        type: "LYING_LONG",
        displayNo: `LYING-20261217-${randomBytes(4).toString("hex")}`,
        escalationMode: "CONFIRM_ONLY",
        score: null,
        verification: null,
        features: { lyingRule: "FLOOR", lyingSince: new Date(Date.now() - 600_000).toISOString(), stillSec: 300 },
      });
      return { ...s, guardian, incident };
    }
    const guardianNotes = (incidentId: string, userId: string) => db.select().from(notifications).where(and(eq(notifications.incidentId, incidentId), eq(notifications.userId, userId)));

    it("낙상 체인으로 전환: 사건은 끝나지 않고 CHAIN이 되며 조치 제한시간이 새로 시작되고 보호자에게 알린다", async () => {
      const w = await lyingWorld();
      const before = closed.length;
      const res = await post(w.incident.id, w.primary, action("ESCALATE_CHAIN"));
      expect(res.status).toBe(200);
      expect(ActionResponse.parse(res.body.data)).toMatchObject({ incidentId: w.incident.id, status: "NOTIFYING_1ST", action: { actionType: "ESCALATE_CHAIN", actedBy: w.primary.id } });

      const after = await incidentOf(w.incident.id);
      expect(after).toMatchObject({ status: "NOTIFYING_1ST", escalationMode: "CHAIN", currentStep: 1, timerPhase: "ACTION", closedAt: null, chainStoppedAt: null });
      const dueIn = after.timerDueAt!.getTime() - Date.now();
      expect(dueIn).toBeGreaterThan((config.alert.action_timeout_sec - 5) * 1000);
      expect(dueIn).toBeLessThanOrEqual(config.alert.action_timeout_sec * 1000 + 1000);
      expect(await actionsOf(w.incident.id)).toMatchObject([{ actionType: "ESCALATE_CHAIN", closeMethod: null }]);
      expect(closed).toHaveLength(before);
      expect((await outboxOf(w.incident.id, "ESCALATION_TIMER")).length).toBeGreaterThanOrEqual(1);
      expect((await outboxOf(w.incident.id, "INCIDENT_CLOSED"))).toHaveLength(0);
      expect((await guardianNotes(w.incident.id, w.guardian.id)).map((n) => n.type)).toEqual(["INCIDENT_GUARDIAN"]);
      expect(updated).toHaveBeenCalled();
    });

    it("전환은 상세 응답의 조치로 보이지 않고, 전환 뒤에도 같은 담당자가 방문 필요로 끝낼 수 있다", async () => {
      const w = await lyingWorld();
      expect((await post(w.incident.id, w.primary, action("ESCALATE_CHAIN"))).status).toBe(200);
      const shown = await detail(w.incident.id, w.primary);
      expect(shown.status).toBe(200);
      expect(shown.body.data).toMatchObject({ action: null, escalationMode: "CHAIN", status: "NOTIFYING_1ST" });
      expect((await post(w.incident.id, w.primary, action("ON_SITE", { closeMethod: "VISIT" }))).status).toBe(200);
      expect(await incidentOf(w.incident.id)).toMatchObject({ status: "RESOLVED", closeMethod: "VISIT" });
    });

    it("같은 요청 ID로 다시 보내면 처음 결과를 돌려주고 타이머·보호자 알림을 더 만들지 않는다", async () => {
      const w = await lyingWorld();
      const body = action("ESCALATE_CHAIN");
      expect((await post(w.incident.id, w.primary, body)).status).toBe(200);
      const timers = (await outboxOf(w.incident.id, "ESCALATION_TIMER")).length;
      const again = await post(w.incident.id, w.primary, body);
      expect(again.status).toBe(200);
      expect(await actionsOf(w.incident.id)).toHaveLength(1);
      expect((await outboxOf(w.incident.id, "ESCALATION_TIMER")).length).toBe(timers);
      expect(await guardianNotes(w.incident.id, w.guardian.id)).toHaveLength(1);
    });

    it("전환 뒤 조치 제한시간이 지나면 낙상과 같은 2차 알림이 가고, 두 번째 전환은 받지 않는다", async () => {
      const w = await lyingWorld();
      expect((await post(w.incident.id, w.primary, action("ESCALATE_CHAIN"))).status).toBe(200);
      await db.update(incidents).set({ timerDueAt: sql`now() - interval '1 second'` as unknown as Date }).where(eq(incidents.id, w.incident.id));
      const registry = createEscalationPhaseRegistry(createStepTimeoutHandlers({ alert: config.alert, logger: logger() }));
      const result = await outbox.transaction((ctx) => runEscalationPhase(ctx, registry, { incidentId: w.incident.id }));
      expect(result).toMatchObject({ kind: "ADVANCED" });
      expect(await incidentOf(w.incident.id)).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, escalationMode: "CHAIN" });
      const second = await step2Notifications(w.incident.id);
      expect(second.map((n) => [n.userId, n.type])).toEqual([[w.secondary.id, "INCIDENT_STEP"]]);

      const again = await post(w.incident.id, w.secondary, action("ESCALATE_CHAIN"));
      expect(again.status).toBe(403);
      expect(again.body.error?.code).toBe("INCIDENT_ACTION_NOT_ALLOWED");
    });

    it("정상(낮잠 등)은 화면만 보고 DISMISSED, 방문 필요는 방문으로 RESOLVED로 끝나고 보호자에게 알리지 않는다", async () => {
      const a = await lyingWorld();
      expect((await post(a.incident.id, a.primary, action("FALSE_ALARM", { closeMethod: "SCREEN_ONLY" }))).status).toBe(200);
      expect(await incidentOf(a.incident.id)).toMatchObject({ status: "DISMISSED", closeMethod: "SCREEN_ONLY", timerPhase: null });
      expect(await guardianNotes(a.incident.id, a.guardian.id)).toHaveLength(0);

      const b = await lyingWorld();
      expect((await post(b.incident.id, b.secondary, action("ON_SITE", { closeMethod: "VISIT" }))).status).toBe(200);
      expect(await incidentOf(b.incident.id)).toMatchObject({ status: "RESOLVED", closeMethod: "VISIT" });
      expect(await guardianNotes(b.incident.id, b.guardian.id)).toHaveLength(0);
    });

    it("낙상 체인 사건에는 전환을 받지 않고(403), 끝난 사건은 409, 배정되지 않은 담당자는 403이다", async () => {
      const s = await setup();
      const chain = await makeIncident(s.recipient.id);
      const refused = await post(chain.id, s.primary, action("ESCALATE_CHAIN"));
      expect(refused.status).toBe(403);
      expect(refused.body.error?.code).toBe("INCIDENT_ACTION_NOT_ALLOWED");

      const w = await lyingWorld();
      expect((await post(w.incident.id, w.primary, action("FALSE_ALARM", { closeMethod: "SCREEN_ONLY" }))).status).toBe(200);
      expect((await post(w.incident.id, w.secondary, action("ESCALATE_CHAIN"))).status).toBe(409);

      const w2 = await lyingWorld();
      expect((await post(w2.incident.id, s.outsider, action("ESCALATE_CHAIN"))).status).toBe(404);
      expect(await incidentOf(w2.incident.id)).toMatchObject({ escalationMode: "CONFIRM_ONLY" });
    });
  });
});
