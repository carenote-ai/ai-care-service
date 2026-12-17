import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { renderIncidentNotification, requestIncidentNotification } from "@ai-care/shared/incident";
import { issueAckToken } from "@ai-care/shared/notification";
import { createOutbox, type Outbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";

// 이슈 #126 완료 조건과 개발 작업 가이드 5-4의 시나리오 가운데 이 이슈의 것을 실제 PostgreSQL로 확인합니다.
// `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md). 사람·이름·주소는 모두 가상 값입니다.
// 알림 발송(#98)은 없어 `PUSH_SEND`를 거치지 않고 알림 행을 직접 만들고, 푸시 워커가 하는 일(토큰 해시 저장)은 같은 함수(`issueAckToken`)를 부릅니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const RECIPIENT_NAME = "김순자";
const ADDRESS_REGION = "가상시 가상구 가상동";
const READ_SEC = config.alert.read_timeout_sec;
const ACTION_SEC = config.alert.action_timeout_sec;

const { agencies, guardians, incidents, notificationEvents, notifications, outboxMessages, recipientAssignments, recipients, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: unknown; traceId: string };
}

describe.skipIf(!TEST_DB_URL)("도착·열람 보고와 로그인 전 긴급 띠 (#126)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let outbox: Outbox;
  let app: FastifyInstance;
  let agencyId: string;
  const lines: string[] = [];
  const updated = vi.fn(async () => undefined);
  const logger = createLogger({ service: "test", level: "debug", write: (line) => void lines.push(line) });

  const makeApp = (outboxForApp: Pick<Outbox, "transaction">) =>
    buildApp({
      logger,
      checkDatabase: async () => undefined,
      notifications: { db, outbox: outboxForApp, config, jwtSecret: SECRET, ackTokenSecret: SECRET, logger, incidentUpdated: updated },
    });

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
    app = await makeApp(outbox);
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
  async function makeUser(role: Role) {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: `가상${role}`,
        phoneEnc: "test-only",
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
  const loginOf = (user: User) => issueAccessToken({ userId: user.id, role: user.role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  /**
   * 사건 하나: 1차 진행 중(1단계, 다음 동작 `READ`), 1차·2차 담당자, 보호자, 배정되지 않은 담당자.
   * 알림은 1차 담당자의 1단계 알림, 2차 담당자의 2단계 알림, 보호자 알림이고 모두 `ackToken` 해시가 저장돼 있습니다(푸시 워커가 하는 일).
   */
  async function world() {
    const first = await makeUser("CARE_WORKER");
    const second = await makeUser("SOCIAL_WORKER");
    const guardian = await makeUser("GUARDIAN");
    const stranger = await makeUser("CARE_WORKER");
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: `R-${randomUUID()}`,
        name: RECIPIENT_NAME,
        birthDate: "1940-01-01",
        gender: "F",
        addressRegion: ADDRESS_REGION,
        addressDetailEnc: "test-only",
        phoneEnc: "test-only",
        agencyId,
        careGroup: "GENERAL",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: "test-only",
        healthNotesEnc: "test-only",
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .returning();
    await db.insert(recipientAssignments).values([
      { recipientId: recipient!.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient!.id, userId: second.id, alertPriority: 2 },
    ]);
    await db.insert(guardians).values({ recipientId: recipient!.id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
    const now = new Date();
    const [incident] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261208-${randomUUID().slice(0, 8)}`,
        recipientId: recipient!.id,
        type: "FALL",
        status: "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        isTest: true,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: now,
        receivedAt: now,
        currentStep: 1,
        stepEnteredAt: now,
        timerPhase: "READ",
        timerDueAt: new Date(now.getTime() + READ_SEC * 1000),
      })
      .returning();
    const text = { recipientName: RECIPIENT_NAME, cameraLabel: "안방", at: now };
    const created = await outbox.transaction(async (ctx) => {
      const base = { incidentId: incident!.id, traceId: incident!.traceId };
      const step1 = await requestIncidentNotification(ctx, { ...base, userId: first.id, type: "INCIDENT_STEP", step: 1, target: "ASSIGNEE", ...renderIncidentNotification("STEP_FALL", text) });
      const step2 = await requestIncidentNotification(ctx, { ...base, userId: second.id, type: "INCIDENT_STEP", step: 2, target: "ASSIGNEE", ...renderIncidentNotification("STEP_FALL", text) });
      const guard = await requestIncidentNotification(ctx, { ...base, userId: guardian.id, type: "INCIDENT_GUARDIAN", step: null, target: "GUARDIAN", ...renderIncidentNotification("GUARDIAN_FALL", text) });
      return { step1: step1.notificationId, step2: step2.notificationId, guardianNote: guard.notificationId };
    });
    const tokens = {
      step1: await issueAckToken(db, SECRET, created.step1),
      step2: await issueAckToken(db, SECRET, created.step2),
      guardianNote: await issueAckToken(db, SECRET, created.guardianNote),
    };
    return { first, second, guardian, stranger, recipient: recipient!, incident: incident!, notes: created, tokens };
  }
  type World = Awaited<ReturnType<typeof world>>;

  async function post(notificationId: string, body: Record<string, unknown>, login: User | null, instance: FastifyInstance = app) {
    const res = await instance.inject({
      method: "POST",
      url: `/api/v1/notifications/${notificationId}/events`,
      headers: login ? { authorization: `Bearer ${loginOf(login)}` } : {},
      payload: body,
    });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body, raw: res.body };
  }
  async function band(incidentId: string, token: string | null, query = "") {
    const res = await app.inject({ method: "GET", url: `/api/v1/incidents/${incidentId}/emergency-band${query}`, headers: token ? { "x-ack-token": token } : {} });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body, raw: res.body, headers: res.headers };
  }

  const noteOf = async (id: string) => (await db.select().from(notifications).where(eq(notifications.id, id)))[0]!;
  const eventsOf = async (id: string) => db.select().from(notificationEvents).where(eq(notificationEvents.notificationId, id));
  const incidentOf = async (id: string) => (await db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const actionTimers = async (incidentId: string) =>
    (await db.select().from(outboxMessages).where(eq(outboxMessages.messageType, "ESCALATION_TIMER")))
      .map((row) => row.envelope as { incidentId: string; payload: { phase: string; step: number } })
      .filter((envelope) => envelope.incidentId === incidentId && envelope.payload.phase === "ACTION");
  const at = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
  const closeIncident = async (w: World) => db.update(incidents).set({ status: "RESOLVED", timerPhase: null, timerDueAt: null }).where(eq(incidents.id, w.incident.id));

  // ── DELIVERED (완료 조건 1) ────────────────────────────────────────────
  describe("도착 보고 (DELIVERED)", () => {
    it("앱이 꺼진 상태에서 ackToken으로 보고하면 기록되고 응답에 사건 진행 여부가 있다", async () => {
      const w = await world();
      const reported = at(-2000);
      const res = await post(w.notes.step1, { status: "DELIVERED", occurredAt: reported, ackToken: w.tokens.step1 }, null);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ notificationId: w.notes.step1, status: "DELIVERED", incident: { id: w.incident.id, isActive: true } });
      expect((await noteOf(w.notes.step1)).status).toBe("DELIVERED");
      const events = await eventsOf(w.notes.step1);
      expect(events.filter((e) => e.status === "DELIVERED")).toMatchObject([{ source: "APP" }]);
      expect(events.find((e) => e.status === "DELIVERED")!.occurredAt.toISOString()).toBe(reported);
    });

    it("로그인 토큰이 있으면 ackToken을 생략하고 보낼 수 있다", async () => {
      const w = await world();
      const res = await post(w.notes.step1, { status: "DELIVERED", occurredAt: at() }, w.first);
      expect(res.status).toBe(200);
      expect((await noteOf(w.notes.step1)).status).toBe("DELIVERED");
    });

    it("끝난 사건의 도착 보고도 받고 isActive가 false다 (앱이 알림을 띄우지 않는다)", async () => {
      const w = await world();
      await closeIncident(w);
      const res = await post(w.notes.step1, { status: "DELIVERED", occurredAt: at(), ackToken: w.tokens.step1 }, null);
      expect(res.status).toBe(200);
      expect(res.body.data.incident).toEqual({ id: w.incident.id, isActive: false });
    });

    it("사건이 없는 일반 알림은 incident가 null이다", async () => {
      const w = await world();
      const [general] = await db
        .insert(notifications)
        .values({ userId: w.first.id, type: "ACCOUNT_APPROVED", channel: "GENERAL", status: "SENT", title: "가입이 승인되었습니다", body: "로그인해서 서비스를 쓸 수 있습니다." })
        .returning();
      const res = await post(general!.id, { status: "READ", occurredAt: at() }, w.first);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ notificationId: general!.id, status: "READ", incident: null });
    });
  });

  // ── READ와 조치 타이머 (완료 조건 2·5, 하지 말 것) ─────────────────────
  describe("열람 보고 (READ)와 조치 타이머", () => {
    it("현재 단계 담당자가 READ를 보내면 열람 기록과 조치 타이머가 함께 저장된다", async () => {
      const w = await world();
      updated.mockClear();
      const res = await post(w.notes.step1, { status: "READ", occurredAt: at() }, w.first);
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("READ");
      expect((await noteOf(w.notes.step1)).status).toBe("READ");
      expect((await eventsOf(w.notes.step1)).map((e) => e.status)).toContain("READ");
      const incident = await incidentOf(w.incident.id);
      expect(incident).toMatchObject({ status: "NOTIFYING_1ST", timerPhase: "ACTION" });
      // 열람(확인)만으로 체인을 멈추지 않습니다. 마감이 "열람 + 조치 제한시간"으로 바뀝니다.
      const remainingMs = incident.timerDueAt!.getTime() - Date.now();
      expect(remainingMs).toBeGreaterThan((ACTION_SEC - 5) * 1000);
      expect(remainingMs).toBeLessThanOrEqual(ACTION_SEC * 1000);
      expect(await actionTimers(w.incident.id)).toMatchObject([{ payload: { phase: "ACTION", step: 1 } }]);
      expect(updated).toHaveBeenCalledTimes(1);
    });

    it("열람 기록 직후 API가 멈춰도(커밋 전 중단) 열람 기록과 조치 타이머는 함께 저장되거나 함께 없다", async () => {
      const w = await world();
      const crashing = await makeApp({
        transaction: (work) =>
          outbox.transaction((ctx) =>
            work({
              ...ctx,
              // 열람 기록과 타이머 행 변경이 끝난 뒤 타이머 메시지를 넣는 자리에서 멈춥니다.
              enqueue: async () => {
                throw new Error("프로세스 중단");
              },
            }),
          ),
      });
      const failed = await post(w.notes.step1, { status: "READ", occurredAt: at() }, w.first, crashing);
      await crashing.close();
      expect(failed.status).toBe(500);
      expect((await eventsOf(w.notes.step1)).map((e) => e.status)).not.toContain("READ");
      expect((await noteOf(w.notes.step1)).status).not.toBe("READ");
      expect(await incidentOf(w.incident.id)).toMatchObject({ timerPhase: "READ" });
      expect(await actionTimers(w.incident.id)).toHaveLength(0);

      // 앱이 다시 보내면 함께 저장된다
      const retry = await post(w.notes.step1, { status: "READ", occurredAt: at() }, w.first);
      expect(retry.status).toBe(200);
      expect((await eventsOf(w.notes.step1)).map((e) => e.status)).toContain("READ");
      expect(await incidentOf(w.incident.id)).toMatchObject({ timerPhase: "ACTION" });
      expect(await actionTimers(w.incident.id)).toHaveLength(1);
    });

    it("이미 다음 단계로 넘어간 뒤 1차의 열람은 기록만 하고 타이머를 만들지 않는다", async () => {
      const w = await world();
      const dueAt = new Date(Date.now() + READ_SEC * 1000);
      await db.update(incidents).set({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "READ", timerDueAt: dueAt }).where(eq(incidents.id, w.incident.id));
      const res = await post(w.notes.step1, { status: "READ", occurredAt: at() }, w.first);
      expect(res.status).toBe(200);
      expect((await noteOf(w.notes.step1)).status).toBe("READ");
      expect(await incidentOf(w.incident.id)).toMatchObject({ currentStep: 2, timerPhase: "READ", timerDueAt: dueAt });
      expect(await actionTimers(w.incident.id)).toHaveLength(0);
    });

    it("2차 담당자의 열람은 2단계가 현재일 때만 타이머를 시작한다", async () => {
      const w = await world();
      // 1단계가 현재인 동안 2차 담당자의 열람: 기록만
      await post(w.notes.step2, { status: "READ", occurredAt: at() }, w.second);
      expect(await incidentOf(w.incident.id)).toMatchObject({ timerPhase: "READ" });
      expect(await actionTimers(w.incident.id)).toHaveLength(0);
      // 2단계로 넘어간 뒤(다른 알림이 아니라 같은 알림을 다시 열람): 타이머 시작
      await db.update(incidents).set({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "READ", timerDueAt: new Date(Date.now() + READ_SEC * 1000) }).where(eq(incidents.id, w.incident.id));
      const res = await post(w.notes.step2, { status: "READ", occurredAt: at() }, w.second);
      expect(res.status).toBe(200);
      expect(await incidentOf(w.incident.id)).toMatchObject({ currentStep: 2, timerPhase: "ACTION" });
      expect(await actionTimers(w.incident.id)).toMatchObject([{ payload: { step: 2 } }]);
    });

    it("보호자가 열람해도 타이머가 바뀌지 않는다 (기록만)", async () => {
      const w = await world();
      const before = await incidentOf(w.incident.id);
      const res = await post(w.notes.guardianNote, { status: "READ", occurredAt: at() }, w.guardian);
      expect(res.status).toBe(200);
      expect((await noteOf(w.notes.guardianNote)).status).toBe("READ");
      const after = await incidentOf(w.incident.id);
      expect(after).toMatchObject({ timerPhase: "READ", timerDueAt: before.timerDueAt });
      expect(await actionTimers(w.incident.id)).toHaveLength(0);
    });

    it("같은 열람을 동시에 두 번 보내도 열람은 하나, 조치 타이머도 하나다", async () => {
      const w = await world();
      const [a, b] = await Promise.all([
        post(w.notes.step1, { status: "READ", occurredAt: at() }, w.first),
        post(w.notes.step1, { status: "READ", occurredAt: at(5) }, w.first),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect((await eventsOf(w.notes.step1)).filter((e) => e.status === "READ")).toHaveLength(1);
      expect(await actionTimers(w.incident.id)).toHaveLength(1);
    });
  });

  // ── 중복·순서·소유 (완료 조건 3·4) ──────────────────────────────────────
  describe("같은 보고·순서·다른 사람의 알림", () => {
    it("같은 보고를 두 번 보내도 처음 시각만 남고 응답은 같다", async () => {
      const w = await world();
      const firstAt = at(-3000);
      const one = await post(w.notes.step1, { status: "DELIVERED", occurredAt: firstAt, ackToken: w.tokens.step1 }, null);
      const two = await post(w.notes.step1, { status: "DELIVERED", occurredAt: at(), ackToken: w.tokens.step1 }, null);
      expect(two.status).toBe(200);
      expect(two.body.data).toEqual(one.body.data);
      const delivered = (await eventsOf(w.notes.step1)).filter((e) => e.status === "DELIVERED");
      expect(delivered).toHaveLength(1);
      expect(delivered[0]!.occurredAt.toISOString()).toBe(firstAt);

      const readAt = at(-1000);
      await post(w.notes.step1, { status: "READ", occurredAt: readAt }, w.first);
      await post(w.notes.step1, { status: "READ", occurredAt: at() }, w.first);
      const read = (await eventsOf(w.notes.step1)).filter((e) => e.status === "READ");
      expect(read).toHaveLength(1);
      expect(read[0]!.occurredAt.toISOString()).toBe(readAt);
    });

    it("다른 사람의 알림 ID로 보고하면 거부된다 (없는 알림과 같은 404)", async () => {
      const w = await world();
      const other = await post(w.notes.step1, { status: "READ", occurredAt: at() }, w.stranger);
      const missing = await post(randomUUID(), { status: "READ", occurredAt: at() }, w.stranger);
      expect(other.status).toBe(404);
      expect(other.body.error!.code).toBe("RESOURCE_NOT_FOUND");
      expect(other.body.error!.message).toBe(missing.body.error!.message);
      expect((await noteOf(w.notes.step1)).status).toBe("QUEUED");
      expect(await eventsOf(w.notes.step1)).toHaveLength(1); // 알림을 만들 때의 QUEUED뿐
      // 보호자가 담당자의 알림으로 보내도 거부된다
      expect((await post(w.notes.step1, { status: "READ", occurredAt: at() }, w.guardian)).status).toBe(404);
      expect(await incidentOf(w.incident.id)).toMatchObject({ timerPhase: "READ" });
    });

    it("다른 알림의 ackToken으로 보고하면 거부된다", async () => {
      const w = await world();
      const res = await post(w.notes.step1, { status: "DELIVERED", occurredAt: at(), ackToken: w.tokens.step2 }, null);
      expect(res.status).toBe(401);
      expect(res.body.error!.code).toBe("AUTH_TOKEN_INVALID");
      expect((await noteOf(w.notes.step1)).status).toBe("QUEUED");
    });

    it("DELIVERED 없이 READ가 먼저 오면 READ가 기록되고, 그 뒤 DELIVERED를 보내도 알림 상태는 READ다", async () => {
      const w = await world();
      expect((await post(w.notes.step1, { status: "READ", occurredAt: at(-1000) }, w.first)).status).toBe(200);
      expect((await eventsOf(w.notes.step1)).map((e) => e.status)).not.toContain("DELIVERED");
      const late = await post(w.notes.step1, { status: "DELIVERED", occurredAt: at(), ackToken: w.tokens.step1 }, null);
      expect(late.status).toBe(200);
      expect((await noteOf(w.notes.step1)).status).toBe("READ");
      expect((await eventsOf(w.notes.step1)).map((e) => e.status)).toEqual(expect.arrayContaining(["READ", "DELIVERED"]));
      // 늦은 DELIVERED는 타이머에 영향이 없다
      expect(await actionTimers(w.incident.id)).toHaveLength(1);
    });

    it("조치까지 끝난 알림은 늦은 보고가 와도 상태가 ACTED에서 바뀌지 않는다", async () => {
      const w = await world();
      await db.update(notifications).set({ status: "ACTED" }).where(eq(notifications.id, w.notes.step1));
      await post(w.notes.step1, { status: "DELIVERED", occurredAt: at(), ackToken: w.tokens.step1 }, null);
      await post(w.notes.step1, { status: "READ", occurredAt: at() }, w.first);
      expect((await noteOf(w.notes.step1)).status).toBe("ACTED");
    });
  });

  // ── ackToken의 한계 (완료 조건 6 앞쪽) ─────────────────────────────────
  describe("ackToken으로는 DELIVERED와 긴급 띠만", () => {
    it("ackToken으로 READ를 보내면 거부되고 아무것도 기록되지 않는다", async () => {
      const w = await world();
      const res = await post(w.notes.step1, { status: "READ", occurredAt: at(), ackToken: w.tokens.step1 }, null);
      expect(res.status).toBe(403);
      expect(res.body.error!.code).toBe("AUTH_ROLE_FORBIDDEN");
      expect((await noteOf(w.notes.step1)).status).toBe("QUEUED");
      expect((await eventsOf(w.notes.step1)).map((e) => e.status)).not.toContain("READ");
      expect(await incidentOf(w.incident.id)).toMatchObject({ timerPhase: "READ" });
    });

    it("토큰이 없거나 틀리면 401이고, 잘못된 로그인 토큰이 있으면 ackToken이 있어도 넘어가지 않는다", async () => {
      const w = await world();
      const none = await post(w.notes.step1, { status: "DELIVERED", occurredAt: at() }, null);
      expect(none.status).toBe(401);
      const forged = await post(w.notes.step1, { status: "DELIVERED", occurredAt: at(), ackToken: `${w.notes.step1}.${"A".repeat(43)}` }, null);
      expect(forged.status).toBe(401);
      const garbage = await post(w.notes.step1, { status: "DELIVERED", occurredAt: at(), ackToken: "k3-test" }, null);
      expect(garbage.status).toBe(401);
      const badLogin = await app.inject({
        method: "POST",
        url: `/api/v1/notifications/${w.notes.step1}/events`,
        headers: { authorization: "Bearer not-a-token" },
        payload: { status: "DELIVERED", occurredAt: at(), ackToken: w.tokens.step1 },
      });
      expect(badLogin.statusCode).toBe(401);
      expect((await noteOf(w.notes.step1)).status).toBe("QUEUED");
    });

    it("해시가 저장되지 않은 알림(푸시를 보내기 전)의 토큰은 거부된다", async () => {
      const w = await world();
      await db.update(notifications).set({ ackTokenHash: null }).where(eq(notifications.id, w.notes.step1));
      const res = await post(w.notes.step1, { status: "DELIVERED", occurredAt: at(), ackToken: w.tokens.step1 }, null);
      expect(res.status).toBe(401);
    });

    it("요청 형식이 틀리면 400이다 (ACTED·시각 형식)", async () => {
      const w = await world();
      expect((await post(w.notes.step1, { status: "ACTED", occurredAt: at() }, w.first)).status).toBe(400);
      expect((await post(w.notes.step1, { status: "READ", occurredAt: "방금" }, w.first)).status).toBe(400);
    });
  });

  // ── 긴급 띠 (완료 조건 6) ──────────────────────────────────────────────
  describe("로그인 전 긴급 띠", () => {
    it("진행 중인 사건이면 가린 이름과 사건 시각만 답하고 응답을 저장하지 않게 한다", async () => {
      const w = await world();
      const res = await band(w.incident.id, w.tokens.step1);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ maskedName: "김○자", detectedAt: w.incident.detectedAt.toISOString() });
      expect(Object.keys(res.body.data).sort()).toEqual(["detectedAt", "maskedName"]);
      expect(res.headers["cache-control"]).toBe("no-store");
      // 전체 이름·주소·대상자 번호·사건 번호가 응답 어디에도 없다
      for (const forbidden of [RECIPIENT_NAME, ADDRESS_REGION, w.recipient.recipientCode, w.recipient.id, w.incident.displayNo]) {
        expect(res.raw).not.toContain(forbidden);
      }
    });

    it("보호자의 알림 토큰으로도 같은 두 필드만 받는다 (토큰으로 더 넓게 열지 않는다)", async () => {
      const w = await world();
      const res = await band(w.incident.id, w.tokens.guardianNote);
      expect(res.status).toBe(200);
      expect(Object.keys(res.body.data).sort()).toEqual(["detectedAt", "maskedName"]);
    });

    it("사건이 끝난 뒤 같은 ackToken으로 조회하면 409 INCIDENT_ALREADY_CLOSED다", async () => {
      const w = await world();
      expect((await band(w.incident.id, w.tokens.step1)).status).toBe(200);
      await closeIncident(w);
      const res = await band(w.incident.id, w.tokens.step1);
      expect(res.status).toBe(409);
      expect(res.body.error!.code).toBe("INCIDENT_ALREADY_CLOSED");
      expect(res.raw).not.toContain("김");
    });

    it("토큰은 요청 헤더로만 받는다: 쿼리의 토큰, 헤더 없음, 틀린 토큰은 401이다", async () => {
      const w = await world();
      expect((await band(w.incident.id, null, `?ackToken=${w.tokens.step1}`)).status).toBe(401);
      expect((await band(w.incident.id, null)).status).toBe(401);
      expect((await band(w.incident.id, `${w.notes.step1}.${"B".repeat(43)}`)).status).toBe(401);
    });

    it("다른 사건의 알림 토큰으로는 조회할 수 없다", async () => {
      const w = await world();
      const other = await world();
      const res = await band(w.incident.id, other.tokens.step1);
      expect(res.status).toBe(401);
      expect(res.raw).not.toContain("김");
    });

    it("띠를 본 것은 열람이 아니다: 알림 상태·열람 기록·타이머가 그대로다", async () => {
      const w = await world();
      const before = await incidentOf(w.incident.id);
      await band(w.incident.id, w.tokens.step1);
      await band(w.incident.id, w.tokens.step1);
      expect((await noteOf(w.notes.step1)).status).toBe("QUEUED");
      expect((await eventsOf(w.notes.step1)).map((e) => e.status)).toEqual(["QUEUED"]);
      expect(await incidentOf(w.incident.id)).toMatchObject({ status: "NOTIFYING_1ST", timerPhase: "READ", timerDueAt: before.timerDueAt });
      expect(await actionTimers(w.incident.id)).toHaveLength(0);
    });
  });

  // ── 열람 보고와 조치 저장이 겹칠 때 (#304) ─────────────────────────────
  // 두 경로가 같은 두 행(사건, 알림)을 잠급니다. 잠그는 순서가 다르면 PostgreSQL이 한쪽을 교착(`40P01`)으로 끊어 500이 됩니다.
  // 순서는 사건 → 알림으로 통일했습니다. 두 요청이 같은 순간에 오기는 어려워서, 첫 번째 시험은 다른 연결이 알림 행을 잡고 있는 동안
  // 열람 보고와 조치 저장을 차례로 기다리게 한 뒤 함께 풀어 줍니다(같은 알림의 다른 보고가 먼저 와 있는 상황).
  describe("열람 보고와 조치 저장이 겹칠 때 (#304)", () => {
    const ROUNDS = 5;
    let both: FastifyInstance;
    const failures: string[] = [];

    beforeEach(() => {
      failures.length = 0;
      errorCodes.length = 0;
    });
    /** 트랜잭션이 실패한 PostgreSQL 오류 코드(교착이면 `40P01`). 앱 로그에는 코드가 남지 않아 outbox를 감싸 모읍니다. */
    const errorCodes: string[] = [];

    beforeAll(async () => {
      const watched: Outbox = {
        ...outbox,
        transaction: (work) =>
          outbox.transaction(work).catch((error: unknown) => {
            const { code, cause } = error as { code?: unknown; cause?: { code?: unknown } };
            errorCodes.push(String(code ?? cause?.code ?? "UNKNOWN"));
            throw error;
          }),
      };
      both = await buildApp({
        logger,
        checkDatabase: async () => undefined,
        notifications: { db, outbox: watched, config, jwtSecret: SECRET, ackTokenSecret: SECRET, logger, incidentUpdated: updated },
        actions: { db, outbox: watched, config, jwtSecret: SECRET, logger, emergencyCall: null },
      });
    });
    afterAll(async () => {
      await both?.close();
    });

    const readBy = (w: World) => post(w.notes.step1, { status: "READ", occurredAt: at() }, w.first, both);
    async function actBy(w: World) {
      const res = await both.inject({
        method: "POST",
        url: `/api/v1/incidents/${w.incident.id}/actions`,
        headers: { authorization: `Bearer ${loginOf(w.first)}` },
        payload: { clientRequestId: randomUUID(), actionType: "ON_SITE", closeMethod: "VISIT" },
      });
      return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body };
    }
    /** 이 시험 DB에서 행 잠금을 기다리는 연결 수 */
    const lockWaiters = async () =>
      Number((await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [dbName])).rows[0]!.n);
    async function untilLockWaiters(count: number) {
      const deadline = Date.now() + 5_000;
      while ((await lockWaiters()) < count) {
        if (Date.now() > deadline) throw new Error(`잠금을 기다리는 연결이 ${count}개가 되지 않음`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    /** 두 응답이 모두 200이고 실패한 트랜잭션이 없는지 봅니다. 아니면 무엇이 났는지 모아 시험 끝에 한꺼번에 보여 줍니다. */
    function bothOk(name: string, round: number, read: { status: number }, act: { status: number }): boolean {
      const codes = errorCodes.splice(0);
      if (read.status === 200 && act.status === 200 && codes.length === 0) return true;
      failures.push(`${name} ${round}회: READ ${read.status}, 조치 ${act.status}, 오류 코드 [${codes.join(", ")}]`);
      return false;
    }

    it("알림 행이 잡혀 있는 동안 열람 보고와 조치 저장이 함께 기다렸다가 풀려도 교착 없이 둘 다 성공한다 (반복)", async () => {
      for (let round = 1; round <= ROUNDS; round += 1) {
        const w = await world();
        const base = await lockWaiters();
        const holder = await pool.connect();
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT id FROM notifications WHERE id = $1 FOR UPDATE", [w.notes.step1]);
          const read = readBy(w);
          await untilLockWaiters(base + 1);
          const act = actBy(w);
          await untilLockWaiters(base + 2);
          await holder.query("COMMIT");
          const [readRes, actRes] = await Promise.all([read, act]);
          if (!bothOk("잠금 대기", round, readRes, actRes)) continue;
        } finally {
          holder.release();
        }
        // 열람이 먼저 잠금을 얻었으므로 조치 타이머가 등록된 뒤 조치로 끝났습니다.
        expect((await noteOf(w.notes.step1)).status).toBe("ACTED");
        expect((await eventsOf(w.notes.step1)).map((e) => e.status).sort()).toEqual(["ACTED", "QUEUED", "READ"]);
        expect((await incidentOf(w.incident.id)).status).toBe("RESOLVED");
        expect(await actionTimers(w.incident.id)).toHaveLength(1);
      }
      expect(failures).toEqual([]);
    }, 60_000);

    it("열람 보고와 조치 저장을 동시에 여러 번 보내도 둘 다 성공한다", async () => {
      for (let round = 1; round <= 20; round += 1) {
        const w = await world();
        const [readRes, actRes] = await Promise.all([readBy(w), actBy(w)]);
        if (!bothOk("동시", round, readRes, actRes)) continue;
        expect((await noteOf(w.notes.step1)).status).toBe("ACTED");
        expect((await incidentOf(w.incident.id)).status).toBe("RESOLVED");
      }
      expect(failures).toEqual([]);
    }, 60_000);
  });

  // ── 로그·개인정보 ──────────────────────────────────────────────────────
  it("토큰 값과 전체 이름은 로그에 남지 않는다", async () => {
    const w = await world();
    lines.length = 0;
    await post(w.notes.step1, { status: "DELIVERED", occurredAt: at(), ackToken: w.tokens.step1 }, null);
    await post(w.notes.step1, { status: "DELIVERED", occurredAt: at(), ackToken: "garbage-token-value" }, null);
    await post(w.notes.step1, { status: "READ", occurredAt: at() }, w.first);
    await band(w.incident.id, w.tokens.step1);
    await band(w.incident.id, w.tokens.step1, `?ackToken=${w.tokens.step1}`);
    const joined = lines.join("\n");
    expect(joined).toContain("도착·열람 보고를 기록");
    expect(joined).not.toContain(w.tokens.step1);
    expect(joined).not.toContain(w.tokens.step1.split(".")[1]!);
    expect(joined).not.toContain("garbage-token-value");
    expect(joined).not.toContain(RECIPIENT_NAME);
    expect(joined).not.toContain(loginOf(w.first));
  });

  it("DB에는 토큰 원문이 아니라 해시만 있다", async () => {
    const w = await world();
    const stored = (await noteOf(w.notes.step1)).ackTokenHash!;
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(stored).not.toContain(w.tokens.step1.split(".")[1]!);
    const rows = await db.select().from(notifications).where(and(eq(notifications.id, w.notes.step1)));
    expect(JSON.stringify(rows)).not.toContain(w.tokens.step1);
  });
});
