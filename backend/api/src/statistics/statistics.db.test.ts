import { randomBytes, randomUUID } from "node:crypto";
import { StatisticsResponse } from "@ai-care/contracts";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig, type Logger } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { buildApp } from "../app.js";

// 이슈 #190 사건·응답 통계 `GET /statistics`(F-MON-04)를 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다.
// 사람·주소·전화번호는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");

const { agencies, incidentActions, incidentEvents, incidents, notificationEvents, notifications, recipientAssignments, recipients, reports, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type IncidentInsert = typeof incidents.$inferInsert;

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: any; traceId: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

describe.skipIf(!TEST_DB_URL)("사건·응답 통계 (#190)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  const lines: string[] = [];
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });
  const logger = (): Logger => createLogger({ service: "test", level: "debug", write: (line) => void lines.push(line) });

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
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    agencyId = agency!.id;
    app = await buildApp({
      logger: logger(),
      checkDatabase: async () => undefined,
      statistics: { db, jwtSecret: SECRET },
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

  async function request(method: "GET" | "POST" | "PUT", url: string, user: User | null, payload?: unknown) {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: user ? { authorization: `Bearer ${tokenOf(user)}` } : {},
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body, raw: res.body };
  }

  /** 1차·2차 생활지원사, 알림 순서 없는 사회복지사·생활지원사가 배정된 대상자와 배정되지 않은 담당자, 보호자, 관리자 */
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
    const viewOnly = await makeUser("CARE_WORKER");
    const outsider = await makeUser("CARE_WORKER");
    const guardian = await makeUser("GUARDIAN");
    const admin = await makeUser("ADMIN");
    await db.insert(recipientAssignments).values([
      { recipientId: recipient!.id, userId: primary.id, alertPriority: 1 },
      { recipientId: recipient!.id, userId: secondary.id, alertPriority: 2 },
      { recipientId: recipient!.id, userId: social.id, alertPriority: null },
      { recipientId: recipient!.id, userId: viewOnly.id, alertPriority: null },
    ]);
    return { recipient: recipient!, primary, secondary, social, viewOnly, outsider, guardian, admin };
  }

  /** 사건 한 건. 기본은 진행 중(1차 단계)입니다. 끝난 사건은 `status`·`closedAt`을 넘깁니다. */
  async function makeIncident(recipientId: string, overrides: Partial<IncidentInsert> = {}) {
    const [row] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261215-${randomBytes(4).toString("hex")}`,
        recipientId,
        type: "FALL",
        status: "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        isTest: false,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: sql`now() - interval '2 hours'` as unknown as Date,
        receivedAt: new Date(),
        currentStep: 1,
        stepEnteredAt: sql`now() - interval '2 hours'` as unknown as Date,
        timerPhase: "READ",
        timerDueAt: sql`now() + interval '1 minute'` as unknown as Date,
        score: 82,
        verification: "OK",
        features: { hipDropSpeed: 1.8 },
        ...overrides,
      })
      .returning();
    return row!;
  }
  /** 시각을 지금보다 `min`분 전으로 만듭니다(DB 시각 기준 값을 SQL로 넘깁니다). */
  const ago = (min: number) => sql`now() - (${min} * interval '1 minute')` as unknown as Date;
  const get = (user: User | null, query = "") => request("GET", `/statistics${query}`, user);
  const RANGE = `?from=${encodeURIComponent(new Date(Date.now() - 86400_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 3600_000).toISOString())}`;

  /** 사건에 체인 알림(1차)과 `READ` 이력, 조치를 단다. 발송 시각은 사건의 `step1NotifiedAt`입니다. */
  async function addResponse(incidentId: string, userId: string, opts: { readAfterSec?: number; actAfterSec?: number; sentMinAgo?: number }) {
    const sentMinAgo = opts.sentMinAgo ?? 60;
    await db.update(incidents).set({ step1NotifiedAt: ago(sentMinAgo) }).where(sql`id = ${incidentId}`);
    if (opts.readAfterSec !== undefined) {
      const [n] = await db
        .insert(notifications)
        .values({ userId, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId, step: 1, status: "READ", title: "긴급 알림", body: "가상 본문" })
        .returning();
      await db.insert(notificationEvents).values({ notificationId: n!.id, status: "READ", occurredAt: sql`now() - (${sentMinAgo} * interval '1 minute') + (${opts.readAfterSec} * interval '1 second')` as unknown as Date, source: "APP" });
    }
    if (opts.actAfterSec !== undefined) {
      await db.insert(incidentActions).values({
        incidentId,
        userId,
        actionType: "ON_SITE",
        closeMethod: "VISIT",
        clientRequestId: randomUUID(),
        actedAt: sql`now() - (${sentMinAgo} * interval '1 minute') + (${opts.actAfterSec} * interval '1 second')` as unknown as Date,
      });
    }
  }

  describe("집계", () => {
    it("배정된 대상자의 사건만, 테스트·모의 사건은 빼고 종류·결과·종료 단계·응답 시간을 센다 (완료 조건 1·2·4)", async () => {
      const s = await setup();
      const other = await setup(); // social이 배정되지 않은 다른 대상자
      const closed = { closedAt: ago(30), timerPhase: null, timerDueAt: null };
      const a = await makeIncident(s.recipient.id, { status: "RESOLVED", closeMethod: "VISIT", outcome: "REAL_FALL", detectedAt: ago(120), ...closed });
      const b = await makeIncident(s.recipient.id, { status: "DISMISSED", closeMethod: "PHONE", currentStep: 2, outcome: "FALSE_ALARM", detectedAt: ago(110), ...closed });
      const c = await makeIncident(s.recipient.id, { status: "ESCALATED_119", currentStep: 2, escalatedAt: ago(100), type: "HELP_REQUEST", detectedAt: ago(100) });
      await makeIncident(s.recipient.id, { status: "NOTIFYING_1ST", type: "LYING_LONG", detectedAt: ago(10) });
      await makeIncident(s.recipient.id, { isTest: true, status: "RESOLVED", closeMethod: "VISIT", closedAt: ago(30), outcome: "REAL_FALL", detectedAt: ago(90) }); // 테스트 사건
      await makeIncident(other.recipient.id, { status: "RESOLVED", closeMethod: "VISIT", outcome: "FALSE_ALARM", detectedAt: ago(80), ...closed }); // 배정 밖
      await addResponse(a.id, s.primary.id, { readAfterSec: 20, actAfterSec: 60 });
      await addResponse(b.id, s.secondary.id, { readAfterSec: 40, actAfterSec: 100 });
      await addResponse(c.id, s.primary.id, {});

      const res = await get(s.social, RANGE);
      expect(res.status, res.raw).toBe(200);
      const data = StatisticsResponse.parse(res.body.data);
      expect(data.incidents).toMatchObject({
        total: 4,
        byType: { FALL: 2, HELP_REQUEST: 1, LYING_LONG: 1 },
        byOutcome: { REAL_FALL: 1, FALSE_ALARM: 1, OTHER: 0, UNCLASSIFIED: 2 },
        resumedCount: 0,
      });
      expect(data.incidents.falseAlarmRate).toBeCloseTo(0.5);
      expect(data.closing).toMatchObject({ FIRST_STEP: { count: 1 }, SECOND_STEP: { count: 1 }, CALL_119: { count: 1 }, OPEN: { count: 1 } });
      expect(data.responseTimes.sentToRead).toEqual({ count: 2, averageSec: 30, medianSec: 30 });
      expect(data.responseTimes.sentToAction).toEqual({ count: 2, averageSec: 80, medianSec: 80 });
      expect(res.body.data.period).toEqual({ from: decodeURIComponent(RANGE.split("&")[0]!.slice(6)), to: decodeURIComponent(RANGE.split("&to=")[1]!) });
    });

    it("기간 밖 사건은 빠지고 `to`는 미만이다", async () => {
      const s = await setup();
      await makeIncident(s.recipient.id, { status: "RESOLVED", closeMethod: "VISIT", closedAt: ago(60 * 24 * 3 - 5), detectedAt: ago(60 * 24 * 3) }); // 3일 전
      const inside = await makeIncident(s.recipient.id, { detectedAt: ago(30) });
      const res = await get(s.social, RANGE);
      expect(res.body.data.incidents.total).toBeGreaterThanOrEqual(1);
      const isolated = await get(s.social, `?from=${encodeURIComponent(new Date(Date.now() - 40 * 60_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() - 20 * 60_000).toISOString())}`);
      expect(isolated.body.data.incidents.total).toBe(1);
      expect(inside.id).toBeTruthy();
    });

    it("이어 간 사건은 건수를 따로 세고 응답 시간에서 빠진다 (완료 조건 3)", async () => {
      const s = await setup();
      const normal = await makeIncident(s.recipient.id, { status: "RESOLVED", closeMethod: "VISIT", closedAt: ago(5), detectedAt: ago(50) });
      const resumed = await makeIncident(s.recipient.id, { status: "RESOLVED", closeMethod: "VISIT", closedAt: ago(5), detectedAt: ago(45) });
      await db.insert(incidentEvents).values({ incidentId: resumed.id, kind: "RESUMED", occurredAt: ago(40) });
      await addResponse(normal.id, s.primary.id, { readAfterSec: 10, actAfterSec: 30, sentMinAgo: 50 });
      await addResponse(resumed.id, s.primary.id, { readAfterSec: 3000, actAfterSec: 3300, sentMinAgo: 49 });
      const only = await get(s.social, `?from=${encodeURIComponent(new Date(Date.now() - 55 * 60_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() - 40 * 60_000).toISOString())}`);
      const data = StatisticsResponse.parse(only.body.data);
      expect(data.incidents).toMatchObject({ total: 2, resumedCount: 1 });
      expect(data.responseTimes.sentToRead).toEqual({ count: 1, averageSec: 10, medianSec: 10 });
      expect(data.responseTimes.sentToAction).toEqual({ count: 1, averageSec: 30, medianSec: 30 });
      expect(data.closing.FIRST_STEP.count).toBe(2);
    });

    it("승인된 사건 보고서만 승인까지 걸린 시간에 센다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, { status: "RESOLVED", closeMethod: "VISIT", closedAt: ago(5), detectedAt: ago(60) });
      const pending = await makeIncident(s.recipient.id, { status: "RESOLVED", closeMethod: "VISIT", closedAt: ago(5), detectedAt: ago(59) });
      await db.insert(reports).values({ type: "INCIDENT", recipientId: s.recipient.id, incidentId: incident.id, status: "APPROVED", isTest: false, createdAt: ago(50), approvedAt: ago(40) });
      await db.insert(reports).values({ type: "INCIDENT", recipientId: s.recipient.id, incidentId: pending.id, status: "PENDING_REVIEW", isTest: false });
      const only = await get(s.social, `?from=${encodeURIComponent(new Date(Date.now() - 65 * 60_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() - 55 * 60_000).toISOString())}`);
      expect(only.body.data.reportApproval).toEqual({ count: 1, averageSec: 600, medianSec: 600 });
    });

    it("사건이 없으면 모두 0이고 비율은 null이다", async () => {
      const s = await setup();
      const res = await get(s.social, `?from=${encodeURIComponent("2020-01-01T00:00:00+09:00")}&to=${encodeURIComponent("2020-01-02T00:00:00+09:00")}`);
      const data = StatisticsResponse.parse(res.body.data);
      expect(data.incidents).toMatchObject({ total: 0, falseAlarmRate: null });
      expect(data.closing.OPEN).toEqual({ count: 0, ratio: null });
    });
  });

  describe("권한과 요청 검사", () => {
    it("생활지원사·보호자·관리자 토큰은 403 AUTH_ROLE_FORBIDDEN이고 인증이 없으면 401이다 (완료 조건 5)", async () => {
      const s = await setup();
      for (const user of [s.primary, s.guardian, s.admin]) {
        const res = await get(user, RANGE);
        expect(res.status).toBe(403);
        expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      }
      expect((await get(null, RANGE)).status).toBe(401);
    });

    it("기간이 없거나 거꾸로면 400이다", async () => {
      const s = await setup();
      expect((await get(s.social, "")).status).toBe(400);
      expect((await get(s.social, `?from=${encodeURIComponent("2026-12-10T00:00:00+09:00")}&to=${encodeURIComponent("2026-12-01T00:00:00+09:00")}`)).status).toBe(400);
    });

    it("응답에 이름·주소·전화번호·사건 ID가 없다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, { detectedAt: ago(30) });
      const res = await get(s.social, RANGE);
      expect(res.raw).not.toMatch(/가상대상자|가상아파트|010-|가상보호자/);
      expect(res.raw).not.toContain(incident.id);
      expect(res.raw).not.toContain(s.recipient.id);
      expect(Object.keys(res.body.data).sort()).toEqual(["closing", "incidents", "period", "reportApproval", "responseTimes"]);
    });
  });
});
