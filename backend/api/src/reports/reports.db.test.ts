import { randomBytes, randomUUID } from "node:crypto";
import { DailyReportContent, GuardianReportDetail, GuardianReportListItem, ReportApprovalResponse, ReportDetail, ReportListItem } from "@ai-care/contracts";
import { and, count, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox, type Outbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";

// 이슈 #141 중간발표 범위의 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 사람·본문은 모두 가상 값입니다. SQS로는 보내지 않습니다(`send`가 아무것도 하지 않는 가짜).

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const RECIPIENT_NAME = "가상대상자이영희";

const { agencies, auditLogs, guardians, incidents, outboxMessages, recipientAssignments, recipients, reportDeliveries, reports, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type ReportInsert = typeof reports.$inferInsert;

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: any; traceId: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
  meta?: { nextCursor?: string | null; traceId: string };
}

const dailyContent = DailyReportContent.parse({
  header: { who: "가상대상자", when: "2026-12-01", where: ["거실"], what: "일일 케어 리포트", how: "카메라 감지", why: "일상 안전 확인" },
  summaryLine: { text: "건강 양호", source: "AI" },
  overallStatus: { activity: "NORMAL", health: "GOOD", meal: "CONFIRMED", mealCount: 2, medication: "TAKEN", emotion: "STABLE" },
  activity: { postureMinutes: { standing: 1, sitting: 1, lying: 1, absent: 1 }, byCamera: [], hourly: [], baseline: null },
  visitLogs: [],
  anomalies: [],
  incidents: [],
  recommendations: [],
  guardian: { summaryLine: "건강하게 지내셨습니다.", recommendations: [] },
});

describe.skipIf(!TEST_DB_URL)("보고서 목록·상세·승인 (#141 중간발표 범위)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let outbox: Outbox;
  let app: FastifyInstance;
  let agencyId: string;
  const logger = createLogger({ service: "test", write: () => undefined });

  /** `enqueueFails`면 아웃박스 등록이 던져 승인 트랜잭션이 통째로 되돌아가는지 봅니다. */
  async function makeApp(options: { enqueueFails?: boolean; logger?: ReturnType<typeof createLogger> } = {}): Promise<FastifyInstance> {
    const used: Outbox = options.enqueueFails
      ? { ...outbox, transaction: (work) => outbox.transaction((ctx) => work({ tx: ctx.tx, pendingIds: ctx.pendingIds, enqueue: async () => Promise.reject(new Error("등록 실패")) })) }
      : outbox;
    const delivery = { resendMaxCount: config.report.resend_max_count, attachments: { get: async () => new TextEncoder().encode("%PDF-fake") } };
    const appLogger = options.logger ?? logger;
    return buildApp({ logger: appLogger, checkDatabase: async () => undefined, reports: { db, outbox: used, jwtSecret: SECRET, logger: appLogger, delivery } });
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
    outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger });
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
        phoneEnc: "enc:test",
        role,
        status: "ACTIVE",
        agencyId: role === "ADMIN" ? null : agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    return row!;
  }
  type User = Awaited<ReturnType<typeof makeUser>>;

  async function request(method: "GET" | "POST" | "PATCH", url: string, user: User | null, instance: FastifyInstance = app, payload?: object) {
    const res = await instance.inject({ method, url: `/api/v1${url}`, headers: user ? { authorization: `Bearer ${tokenOf(user.id, user.role)}` } : {}, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: (res.body.startsWith("{") ? JSON.parse(res.body) : {}) as Body, raw: res.body };
  }

  /** 대상자 한 명에 사회복지사(1차)와 생활지원사가 배정되고, 배정되지 않은 사회복지사·생활지원사·관리자가 있는 세계 */
  async function setup() {
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-${randomBytes(3).toString("hex").toUpperCase()}`,
        name: RECIPIENT_NAME,
        birthDate: "1945-03-02",
        gender: "여",
        addressRegion: "가상시 가상구 가상동",
        addressDetailEnc: "enc:address",
        phoneEnc: "enc:phone",
        agencyId,
        careGroup: "INTENSIVE",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: "enc:contacts",
        livingNotes: "가상 생활환경 메모",
        healthNotesEnc: "enc:health",
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .returning();
    const social = await makeUser("SOCIAL_WORKER");
    const careWorker = await makeUser("CARE_WORKER");
    const otherSocial = await makeUser("SOCIAL_WORKER");
    const otherCare = await makeUser("CARE_WORKER");
    const admin = await makeUser("ADMIN");
    await db.insert(recipientAssignments).values([
      { recipientId: recipient!.id, userId: social.id, alertPriority: 2 },
      { recipientId: recipient!.id, userId: careWorker.id, alertPriority: 1 },
    ]);
    return { recipient: recipient!, social, careWorker, otherSocial, otherCare, admin };
  }

  let seq = 0;
  const dateOf = (n: number) => new Date(Date.UTC(2027, 0, n)).toISOString().slice(0, 10);
  async function makeReport(recipientId: string, overrides: Partial<ReportInsert> = {}) {
    seq += 1;
    const [row] = await db
      .insert(reports)
      .values({
        type: "DAILY",
        recipientId,
        reportDate: dateOf(seq),
        status: "PENDING_REVIEW",
        content: dailyContent,
        aiStatus: "OK",
        modelName: "test-model",
        promptVersion: "test",
        generationMs: 0,
        hasAnomaly: false,
        isTest: true,
        ...overrides,
      })
      .returning();
    return row!;
  }

  async function makeIncidentReport(recipientId: string, options: { outcome: boolean; agencyChecked?: boolean; guardianChecked?: boolean }) {
    const [incident] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261208-${randomBytes(4).toString("hex")}`,
        recipientId,
        type: "FALL",
        status: "RESOLVED",
        escalationMode: "CHAIN",
        isTest: true,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: sql`now() - interval '2 hours'` as unknown as Date,
        receivedAt: new Date(),
        score: 82,
        verification: "OK",
        features: { hipDropSpeed: 1.8 },
        ...(options.outcome ? { outcome: "REAL_FALL" as const, outcomeAt: new Date() } : {}),
      })
      .returning();
    return makeReport(recipientId, {
      type: "INCIDENT",
      reportDate: null,
      incidentId: incident!.id,
      content: { summary: { text: "가상 요약", source: "AI" } },
      isAgencyPreviewChecked: options.agencyChecked ?? false,
      isGuardianPreviewChecked: options.guardianChecked ?? false,
    });
  }

  const statusOf = async (reportId: string) => (await db.select({ status: reports.status }).from(reports).where(eq(reports.id, reportId)))[0]?.status;
  const indexRows = async (reportId: string) =>
    (await db.select().from(outboxMessages).where(eq(outboxMessages.messageType, "REPORT_INDEX"))).filter(
      (row) => (row.envelope as { payload: { reportId: string } }).payload.reportId === reportId,
    );
  const deliverRows = async (reportId: string) =>
    (await db.select().from(outboxMessages).where(eq(outboxMessages.messageType, "REPORT_DELIVER"))).filter(
      (row) => (row.envelope as { payload?: { reportId?: string } }).payload?.reportId === reportId,
    );
  const approvalAudits = async (reportId: string) => db.select().from(auditLogs).where(and(eq(auditLogs.action, "REPORT_APPROVED"), eq(auditLogs.targetId, reportId)));
  const approve = (reportId: string, user: User | null, instance?: FastifyInstance) => request("POST", `/reports/${reportId}/approval`, user, instance);

  async function makeGuardian(recipientId: string) {
    const guardian = await makeUser("GUARDIAN");
    await db.insert(guardians).values({ recipientId, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
    return guardian;
  }
  const deliverTo = async (reportId: string, userId: string, status: "PENDING" | "DELIVERED" | "DELIVERY_FAILED" = "DELIVERED") => {
    await db.insert(reportDeliveries).values({ reportId, audience: "GUARDIAN", channel: "APP_PUSH", guardianUserId: userId, status, attemptCount: 1 });
  };
  const readAtOf = async (reportId: string) => (await db.select({ readAt: reportDeliveries.readAt }).from(reportDeliveries).where(eq(reportDeliveries.reportId, reportId)))[0]?.readAt;
  const viewAudits = async (reportId: string) => db.select().from(auditLogs).where(and(eq(auditLogs.action, "REPORT_VIEWED"), eq(auditLogs.targetId, reportId)));

  // ── 보호자 토큰 (#140, 명세 04 F-RPT-07 6번) ──────────────────────────────
  it("연결된 보호자도 승인은 403이고, 전달받지 않은 보고서는 목록·상세에 없다", async () => {
    const w = await setup();
    const report = await makeReport(w.recipient.id, { status: "APPROVED" });
    const guardian = await makeGuardian(w.recipient.id);
    const approval = await request("POST", `/reports/${report.id}/approval`, guardian);
    expect(approval.status).toBe(403);
    expect(approval.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
    expect((await request("GET", "/reports", guardian)).body.data).toEqual([]);
    expect((await request("GET", `/reports/${report.id}`, guardian)).status).toBe(404);
  });

  // ── 승인 권한 (완료 조건 1) ────────────────────────────────────────────
  describe("승인 권한", () => {
    it("배정되지 않은 사회복지사·생활지원사·관리자의 승인은 403이고 아무것도 바뀌지 않는다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      const cases: [User, string][] = [
        [w.otherSocial, "RESOURCE_NOT_FOUND"],
        [w.careWorker, "AUTH_ROLE_FORBIDDEN"], // 배정된 생활지원사도 승인할 수 없다
        [w.otherCare, "AUTH_ROLE_FORBIDDEN"],
        [w.admin, "AUTH_ROLE_FORBIDDEN"],
      ];
      for (const [user, code] of cases) {
        const res = await approve(report.id, user);
        expect(res.status).toBe(code === "RESOURCE_NOT_FOUND" ? 404 : 403);
        expect(res.body.error?.code).toBe(code);
      }
      expect((await approve(report.id, null)).status).toBe(401);
      expect(await statusOf(report.id)).toBe("PENDING_REVIEW");
      expect(await deliverRows(report.id)).toHaveLength(0);
      expect(await approvalAudits(report.id)).toHaveLength(0);
    });

    it("없는 보고서는 404이고 UUID가 아니면 400이다", async () => {
      const w = await setup();
      expect((await approve(randomUUID(), w.social)).status).toBe(404);
      expect((await approve("not-a-uuid", w.social)).status).toBe(400);
    });
  });

  // ── 승인 (완료 조건 2) ─────────────────────────────────────────────────
  describe("승인", () => {
    it("\"입력이 바뀜\"이 켜진 일일 리포트는 409 REPORT_INPUT_CHANGED이고 상태·전달 작업·감사 로그가 그대로다 (#972)", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id, { isInputChanged: true });
      const res = await approve(report.id, w.social);
      expect(res.status).toBe(409);
      expect(res.body.error?.code).toBe("REPORT_INPUT_CHANGED");
      expect(await statusOf(report.id)).toBe("PENDING_REVIEW");
      expect(await deliverRows(report.id)).toHaveLength(0);
      expect(await auditsOf(report.id, "REPORT_APPROVED")).toHaveLength(0);
    });

    it("승인할 때 기관 수신 주소를 보고서에 고정하고, 승인 뒤에 기관 주소를 바꿔도 그대로다 (#896)", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      expect((await approve(report.id, w.social)).status).toBe(200);
      try {
        await db.update(agencies).set({ reportEmail: "changed-after-approval@example.test" }).where(eq(agencies.id, agencyId));
        const [row] = await db.select().from(reports).where(eq(reports.id, report.id));
        expect(row?.approvedAgencyEmail).toBe("agency@example.test");
      } finally {
        await db.update(agencies).set({ reportEmail: "agency@example.test" }).where(eq(agencies.id, agencyId));
      }
    });

    it("승인할 때 기관 주소가 비어 있으면 고정값도 비어 있다 (#896)", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      try {
        await db.update(agencies).set({ reportEmail: "  " }).where(eq(agencies.id, agencyId));
        expect((await approve(report.id, w.social)).status).toBe(200);
      } finally {
        await db.update(agencies).set({ reportEmail: "agency@example.test" }).where(eq(agencies.id, agencyId));
      }
      const [row] = await db.select().from(reports).where(eq(reports.id, report.id));
      expect(row?.approvedAgencyEmail).toBeNull();
    });

    it("승인하면 APPROVED와 REPORT_DELIVER 아웃박스 행과 감사 로그가 함께 생긴다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      const res = await approve(report.id, w.social);
      expect(res.status).toBe(200);
      const data = ReportApprovalResponse.parse(res.body.data);
      expect(data).toMatchObject({ id: report.id, status: "APPROVED", approvedBy: w.social.id });

      const [row] = await db.select().from(reports).where(eq(reports.id, report.id));
      expect(row).toMatchObject({ status: "APPROVED", reviewedBy: w.social.id });
      expect(row?.approvedAt?.toISOString()).toBe(data.approvedAt);

      const delivers = await deliverRows(report.id);
      expect(delivers).toHaveLength(1);
      expect(delivers[0]).toMatchObject({ queue: "REPORT", messageType: "REPORT_DELIVER" });
      expect(delivers[0]?.envelope).toMatchObject({
        type: "REPORT_DELIVER",
        idempotencyKey: `REPORT_DELIVER:${report.id}:1`,
        traceId: res.body.meta?.traceId,
        payload: { reportId: report.id },
      });
      // 개인정보(대상자 이름)는 메시지에 없다.
      expect(JSON.stringify(delivers[0]?.envelope)).not.toContain(RECIPIENT_NAME);

      // 원본 색인 작업도 같은 트랜잭션에 등록된다(#165).
      const indexes = await indexRows(report.id);
      expect(indexes).toHaveLength(1);
      expect(indexes[0]?.envelope).toMatchObject({
        idempotencyKey: `REPORT_INDEX:${report.id}:1:INTERNAL:-`,
        payload: { reportId: report.id, revision: 1, audience: "INTERNAL", guardianUserId: null },
      });

      const audits = await approvalAudits(report.id);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ actorId: w.social.id, targetType: "REPORT", result: "SUCCESS", traceId: res.body.meta?.traceId });
      expect(JSON.stringify(audits[0]?.detail)).not.toContain(RECIPIENT_NAME);
    });

    it("이미 승인된 보고서의 승인은 409 REPORT_STATUS_CONFLICT이고 전달 작업이 더 생기지 않는다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      expect((await approve(report.id, w.social)).status).toBe(200);
      const again = await approve(report.id, w.social);
      expect(again.status).toBe(409);
      expect(again.body.error).toMatchObject({ code: "REPORT_STATUS_CONFLICT", details: { status: "APPROVED" } });
      expect(await deliverRows(report.id)).toHaveLength(1);
      expect(await approvalAudits(report.id)).toHaveLength(1);
    });

    it("검토 대기가 아닌 상태(GENERATING·REJECTED·DELIVERED)의 승인은 409다", async () => {
      const w = await setup();
      for (const status of ["GENERATING", "REJECTED", "DELIVERED", "DELIVERY_FAILED"] as const) {
        const report = await makeReport(w.recipient.id, { status, ...(status === "GENERATING" ? { content: null, aiStatus: null } : {}) });
        const res = await approve(report.id, w.social);
        expect(res.status).toBe(409);
        expect(res.body.error).toMatchObject({ code: "REPORT_STATUS_CONFLICT", details: { status } });
        expect(await statusOf(report.id)).toBe(status);
        expect(await deliverRows(report.id)).toHaveLength(0);
      }
    });

    it("행 잠금을 잡은 채 승인 4건을 동시에 보내면 한 번만 성공하고 나머지는 409이며 전달 작업·감사 로그는 한 건이다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      const secondSocial = await makeUser("SOCIAL_WORKER");
      await db.insert(recipientAssignments).values({ recipientId: w.recipient.id, userId: secondSocial.id, alertPriority: null });

      // 장벽: 별도 연결이 보고서 행 잠금을 쥐고 있는 동안 승인 요청이 모두 도착해 기다리게 한다. 잠금을 풀면 경합이 한꺼번에 풀린다.
      const barrier = new pg.Client({ connectionString: new URL(`/${dbName}`, TEST_DB_URL).toString() });
      await barrier.connect();
      let released = false;
      const release = async (command: "COMMIT" | "ROLLBACK") => {
        if (released) return;
        released = true;
        await barrier.query(command);
        await barrier.end();
      };
      let results: Awaited<ReturnType<typeof approve>>[];
      try {
        await barrier.query("BEGIN");
        await barrier.query("SELECT id FROM reports WHERE id = $1 FOR UPDATE", [report.id]);
        const inflight = [approve(report.id, w.social), approve(report.id, secondSocial), approve(report.id, w.social), approve(report.id, secondSocial)];
        // 승인 4건이 모두 도착해 잠금 대기에 들어갈 시간을 준다.
        await new Promise((resolve) => setTimeout(resolve, 1000));
        await release("COMMIT");
        results = await Promise.all(inflight);
      } finally {
        await release("ROLLBACK");
      }

      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 409, 409, 409]);
      for (const loser of results.filter((r) => r.status === 409)) {
        expect(loser.body.error).toMatchObject({ code: "REPORT_STATUS_CONFLICT" });
      }
      expect(await statusOf(report.id)).toBe("APPROVED");
      expect(await deliverRows(report.id)).toHaveLength(1);
      expect(await approvalAudits(report.id)).toHaveLength(1);
    });

    it("전달 작업을 등록하지 못하면 승인도 감사 로그도 남지 않는다(한 트랜잭션)", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      const broken = await makeApp({ enqueueFails: true });
      try {
        const res = await approve(report.id, w.social, broken);
        expect(res.status).toBe(500);
      } finally {
        await broken.close();
      }
      expect(await statusOf(report.id)).toBe("PENDING_REVIEW");
      expect(await deliverRows(report.id)).toHaveLength(0);
      expect(await approvalAudits(report.id)).toHaveLength(0);
      // 실패 뒤 다시 승인하면 정상으로 승인된다.
      expect((await approve(report.id, w.social)).status).toBe(200);
      expect(await deliverRows(report.id)).toHaveLength(1);
    });
  });

  // ── 사건 보고서 (완료 조건 3) ──────────────────────────────────────────
  describe("사건 보고서 승인", () => {
    it("결과 분류가 없으면 409 REPORT_OUTCOME_REQUIRED다", async () => {
      const w = await setup();
      const report = await makeIncidentReport(w.recipient.id, { outcome: false, agencyChecked: true, guardianChecked: true });
      const res = await approve(report.id, w.social);
      expect(res.status).toBe(409);
      expect(res.body.error?.code).toBe("REPORT_OUTCOME_REQUIRED");
      expect(await statusOf(report.id)).toBe("PENDING_REVIEW");
      expect(await deliverRows(report.id)).toHaveLength(0);
    });

    it("결과 분류가 있어도 미리 보기 확인이 하나라도 없으면 409 REPORT_PREVIEW_REQUIRED다(이번 범위에는 확인을 채우는 길이 없다)", async () => {
      const w = await setup();
      for (const [agencyChecked, guardianChecked] of [
        [false, false],
        [true, false],
        [false, true],
      ] as const) {
        const report = await makeIncidentReport(w.recipient.id, { outcome: true, agencyChecked, guardianChecked });
        const res = await approve(report.id, w.social);
        expect(res.status).toBe(409);
        expect(res.body.error?.code).toBe("REPORT_PREVIEW_REQUIRED");
        expect(await statusOf(report.id)).toBe("PENDING_REVIEW");
      }
    });

    it("결과 분류와 미리 보기 확인이 모두 있으면 승인되고 전달 작업에 사건 ID가 실린다", async () => {
      const w = await setup();
      const report = await makeIncidentReport(w.recipient.id, { outcome: true, agencyChecked: true, guardianChecked: true });
      expect((await approve(report.id, w.social)).status).toBe(200);
      const [deliver] = await deliverRows(report.id);
      expect(deliver?.envelope).toMatchObject({ incidentId: report.incidentId });
    });
  });

  // ── 목록·상세 (완료 조건 4) ────────────────────────────────────────────
  describe("목록과 상세", () => {
    it("목록은 contracts 형식이고 다른 사회복지사의 대상자 보고서는 없다", async () => {
      const w = await setup();
      const mine = await makeReport(w.recipient.id, { hasAnomaly: true, anomalyReasons: [{ code: "MEAL_SKIPPED", text: "식사를 거름" }], aiStatus: "FAILED", isInputChanged: true });
      const other = await setup();
      const theirs = await makeReport(other.recipient.id);

      const res = await request("GET", "/reports?limit=100", w.social);
      expect(res.status).toBe(200);
      const items = (res.body.data as unknown[]).map((item) => ReportListItem.parse(item));
      const ids = items.map((item) => item.id);
      expect(ids).toContain(mine.id);
      expect(ids).not.toContain(theirs.id);
      expect(items.find((item) => item.id === mine.id)).toMatchObject({
        type: "DAILY",
        status: "PENDING_REVIEW",
        hasAnomaly: true,
        isAiGenerationFailed: true,
        isInputChanged: true,
        isTest: true,
        recipient: { id: w.recipient.id, name: RECIPIENT_NAME },
      });
      // 목록 줄에는 본문이 없다.
      expect(res.raw).not.toContain("summaryLine");
      expect(res.body.meta).toHaveProperty("nextCursor");
    });

    it("목록은 사회복지사와 관리자만 부를 수 있다", async () => {
      const w = await setup();
      for (const user of [w.careWorker]) {
        const res = await request("GET", "/reports", user);
        expect(res.status).toBe(403);
        expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      }
      expect((await request("GET", "/reports", null)).status).toBe(401);
    });

    it("이상 소견 건이 위, 그 안에서 최신순이고 커서로 이어 읽어도 줄이 겹치거나 빠지지 않는다", async () => {
      const w = await setup();
      const plain1 = await makeReport(w.recipient.id);
      const anomaly = await makeReport(w.recipient.id, { hasAnomaly: true });
      const plain2 = await makeReport(w.recipient.id);
      const plain3 = await makeReport(w.recipient.id);

      const seen: string[] = [];
      let cursor: string | null = null;
      for (let pageNo = 0; pageNo < 10; pageNo += 1) {
        const res: Awaited<ReturnType<typeof request>> = await request("GET", `/reports?limit=2${cursor ? `&cursor=${cursor}` : ""}`, w.social);
        expect(res.status).toBe(200);
        const page = (res.body.data as { id: string }[]).map((item) => item.id);
        expect(page.length).toBeLessThanOrEqual(2);
        seen.push(...page);
        cursor = res.body.meta?.nextCursor ?? null;
        if (!cursor) break;
      }
      expect(seen).toEqual([anomaly.id, plain3.id, plain2.id, plain1.id]);
      expect(new Set(seen).size).toBe(seen.length);
    });

    it("created_at이 같은 줄이 여럿이어도 id 순서로 끊기고 커서로 이어 읽어도 겹치거나 빠지지 않는다", async () => {
      const w = await setup();
      // 한 INSERT는 한 트랜잭션이라 created_at(now())이 모두 같다.
      const rows = await db
        .insert(reports)
        .values(
          [0, 1, 2, 3, 4].map(() => {
            seq += 1;
            return {
              type: "DAILY" as const,
              recipientId: w.recipient.id,
              reportDate: dateOf(seq),
              status: "PENDING_REVIEW" as const,
              content: dailyContent,
              aiStatus: "OK" as const,
              modelName: "test-model",
              promptVersion: "test",
              generationMs: 0,
              hasAnomaly: false,
              isTest: true,
            };
          }),
        )
        .returning({ id: reports.id, createdAt: reports.createdAt });
      expect(new Set(rows.map((r) => r.createdAt.getTime())).size).toBe(1);

      const seen: string[] = [];
      let cursor: string | null = null;
      for (let pageNo = 0; pageNo < 10; pageNo += 1) {
        const res: Awaited<ReturnType<typeof request>> = await request("GET", `/reports?limit=2${cursor ? `&cursor=${cursor}` : ""}`, w.social);
        expect(res.status).toBe(200);
        seen.push(...(res.body.data as { id: string }[]).map((item) => item.id));
        cursor = res.body.meta?.nextCursor ?? null;
        if (!cursor) break;
      }
      expect(seen).toEqual(rows.map((r) => r.id).sort().reverse());
    });

    it("상태·종류로 거르고, 깨진 커서는 400이다", async () => {
      const w = await setup();
      const pending = await makeReport(w.recipient.id);
      const approved = await makeReport(w.recipient.id, { status: "APPROVED" });
      const incident = await makeIncidentReport(w.recipient.id, { outcome: true });

      const ids = async (query: string) => ((await request("GET", `/reports?limit=100&${query}`, w.social)).body.data as { id: string }[]).map((item) => item.id);
      const byStatus = await ids("status=APPROVED");
      expect(byStatus).toContain(approved.id);
      expect(byStatus).not.toContain(pending.id);
      const byType = await ids("type=INCIDENT");
      expect(byType).toContain(incident.id);
      expect(byType).not.toContain(pending.id);

      expect((await request("GET", "/reports?cursor=%25%25", w.social)).status).toBe(400);
      expect((await request("GET", "/reports?status=NOPE", w.social)).status).toBe(400);
    });

    it("`isTest=false`이면 테스트 건을 뺀다", async () => {
      const w = await setup();
      const test = await makeReport(w.recipient.id, { isTest: true });
      const real = await makeReport(w.recipient.id, { isTest: false });
      const res = await request("GET", "/reports?limit=100&isTest=false", w.social);
      const ids = (res.body.data as { id: string }[]).map((item) => item.id);
      expect(ids).toContain(real.id);
      expect(ids).not.toContain(test.id);
    });

    it("상세는 배정된 사회복지사·생활지원사에게 본문과 이상 소견 사유와 모델 이름을 주고 열람을 감사 로그에 남긴다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id, { hasAnomaly: true, anomalyReasons: [{ code: "MEAL_SKIPPED", text: "식사를 거름" }] });
      for (const user of [w.social, w.careWorker]) {
        const res = await request("GET", `/reports/${report.id}`, user);
        expect(res.status).toBe(200);
        const detail = ReportDetail.parse(res.body.data);
        expect(detail).toMatchObject({
          id: report.id,
          modelName: "test-model",
          version: 1,
          revision: 1,
          anomalyReasons: [{ code: "MEAL_SKIPPED", text: "식사를 거름" }],
          recipient: { name: RECIPIENT_NAME },
        });
        expect(detail.content).toMatchObject({ summaryLine: { text: "건강 양호" } });
      }
      const [counted] = await db
        .select({ n: count() })
        .from(auditLogs)
        .where(and(eq(auditLogs.action, "REPORT_VIEWED"), eq(auditLogs.targetId, report.id)));
      expect(counted?.n).toBe(2);
    });

    it("다른 사회복지사·생활지원사의 대상자 보고서 상세는 403이다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      const forbidden: [User, string][] = [
        [w.otherSocial, "RESOURCE_NOT_FOUND"],
        [w.otherCare, "RESOURCE_NOT_FOUND"],
      ];
      for (const [user, code] of forbidden) {
        const res = await request("GET", `/reports/${report.id}`, user);
        expect(res.status).toBe(404);
        expect(res.body.error?.code).toBe(code);
        expect(res.raw).not.toContain("summaryLine");
      }
      const [counted] = await db
        .select({ n: count() })
        .from(auditLogs)
        .where(and(eq(auditLogs.action, "REPORT_VIEWED"), eq(auditLogs.targetId, report.id)));
      expect(counted?.n).toBe(0);
      expect((await request("GET", `/reports/${randomUUID()}`, w.social)).status).toBe(404);
    });

    it("생성 중인 보고서의 상세는 본문이 null이다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id, { status: "GENERATING", content: null, aiStatus: null, modelName: null });
      const res = await request("GET", `/reports/${report.id}`, w.social);
      expect(res.status).toBe(200);
      expect(ReportDetail.parse(res.body.data)).toMatchObject({ status: "GENERATING", content: null, modelName: null });
    });
  });

  // ── #141 남은 범위: 수정·수정 내역·일괄 승인·미리 보기·관리자 응답 ─────
  const patch = (reportId: string, user: User, version: number, changes: { path: string; text: string }[]) =>
    request("PATCH", `/reports/${reportId}`, user, app, { version, changes });
  const summary = (text: string) => [{ path: "summaryLine.text", text }];
  const auditsOf = (reportId: string, action: "REPORT_APPROVED" | "REPORT_EDITED" | "ADMIN_REPORT_VIEWED") =>
    db.select().from(auditLogs).where(and(eq(auditLogs.action, action), eq(auditLogs.targetId, reportId)));

  describe("수정", () => {
    it("배정되지 않은 사회복지사의 수정은 404, 생활지원사·관리자의 수정은 403이다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      for (const user of [w.otherSocial, w.careWorker, w.otherCare, w.admin]) {
        expect((await patch(report.id, user, 1, summary("고침"))).status).toBe(user === w.otherSocial ? 404 : 403);
      }
    });

    it("고친 문장의 이전 내용이 수정 내역에 남고 버전이 오른다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      const res = await patch(report.id, w.social, 1, summary("고친 요약"));
      expect(res.status).toBe(200);
      expect(res.body.data.version).toBe(2);
      expect(res.body.data.content.summaryLine.text).toBe("고친 요약");
      const history = await request("GET", `/reports/${report.id}/revisions`, w.social);
      expect(history.body.data.items[0]).toMatchObject({ reason: "EDITED", edits: [{ path: "summaryLine.text", before: "건강 양호", after: "고친 요약" }], createdBy: { id: w.social.id } });
      expect(await auditsOf(report.id, "REPORT_EDITED")).toHaveLength(1);
    });

    it("코드가 계산한 수치와 없는 배열 번호는 400이고 아무것도 바뀌지 않는다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      for (const path of ["activity.postureMinutes.standing", "overallStatus.health", "recommendations.0.text", "__proto__.x"]) {
        const res = await patch(report.id, w.social, 1, [{ path, text: "1" }]);
        expect(res.status).toBe(400);
        expect(res.body.error?.code).toBe("VALIDATION_FAILED");
      }
      expect((await db.select({ version: reports.version }).from(reports).where(eq(reports.id, report.id)))[0]?.version).toBe(1);
    });

    it("승인된 보고서를 고치면 409 REPORT_STATUS_CONFLICT다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id, { status: "APPROVED" });
      expect((await patch(report.id, w.social, 1, summary("고침"))).body.error?.code).toBe("REPORT_STATUS_CONFLICT");
    });

    it("같은 버전으로 두 번 저장하면 두 번째는 409 REPORT_VERSION_CONFLICT다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      expect((await patch(report.id, w.social, 1, summary("첫째"))).status).toBe(200);
      const second = await patch(report.id, w.social, 1, summary("둘째"));
      expect(second.status).toBe(409);
      expect(second.body.error?.code).toBe("REPORT_VERSION_CONFLICT");
    });
  });

  describe("일괄 승인", () => {
    it("이상 소견·사건 보고서·배정 밖 건만 거부하고 3건 승인은 감사 로그 3줄이다", async () => {
      const w = await setup();
      const other = await setup();
      const ok = [await makeReport(w.recipient.id), await makeReport(w.recipient.id), await makeReport(w.recipient.id)];
      const anomaly = await makeReport(w.recipient.id, { hasAnomaly: true });
      const incident = await makeIncidentReport(w.recipient.id, { outcome: true, agencyChecked: true, guardianChecked: true });
      const foreign = await makeReport(other.recipient.id);
      const ids = [...ok, anomaly, incident, foreign].map((r) => r.id);
      const res = await request("POST", "/report-approvals", w.social, app, { reportIds: ids });
      expect(res.status).toBe(200);
      expect(res.body.data.results.map((r: { status?: string; error?: { code: string } }) => r.status ?? r.error?.code)).toEqual([
        "APPROVED",
        "APPROVED",
        "APPROVED",
        "REPORT_HAS_ANOMALY",
        "REPORT_STATUS_CONFLICT",
        "RESOURCE_NOT_FOUND",
      ]);
      let audits = 0;
      for (const report of ok) {
        audits += (await auditsOf(report.id, "REPORT_APPROVED")).length;
        expect(await deliverRows(report.id)).toHaveLength(1);
      }
      expect(audits).toBe(3);
      expect(await statusOf(anomaly.id)).toBe("PENDING_REVIEW");
    });

    it("\"입력이 바뀜\"이 켜진 건만 REPORT_INPUT_CHANGED로 거부하고 나머지는 승인한다 (#972)", async () => {
      const w = await setup();
      const ok = await makeReport(w.recipient.id);
      const changed = await makeReport(w.recipient.id, { isInputChanged: true });
      const res = await request("POST", "/report-approvals", w.social, app, { reportIds: [changed.id, ok.id] });
      expect(res.status).toBe(200);
      expect(res.body.data.results.map((r: { status?: string; error?: { code: string } }) => r.status ?? r.error?.code)).toEqual(["REPORT_INPUT_CHANGED", "APPROVED"]);
      expect(await statusOf(changed.id)).toBe("PENDING_REVIEW");
      expect(await deliverRows(changed.id)).toHaveLength(0);
      expect(await auditsOf(changed.id, "REPORT_APPROVED")).toHaveLength(0);
      expect(await statusOf(ok.id)).toBe("APPROVED");
    });
  });

  describe("미리 보기", () => {
    it("일일 리포트의 보호자용은 뺀 항목과 받는 곳을 함께 준다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      const guardian = await makeUser("GUARDIAN");
      await db.insert(guardians).values({ recipientId: w.recipient.id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
      const res = await request("GET", `/reports/${report.id}/previews?audience=GUARDIAN`, w.social);
      expect(res.status).toBe(200);
      expect(res.body.data.recipients).toEqual({ agencyEmail: "agency@example.test", guardianCount: 1 });
      expect(res.body.data.omitted.length).toBeGreaterThan(0);
      expect(res.body.data.copy).not.toHaveProperty("anomalies");
      const agency = await request("GET", `/reports/${report.id}/previews?audience=AGENCY`, w.social);
      expect(agency.body.data.copy.review).toBeNull();
    });

    it("사건 보고서는 둘 다 미리 봐야 승인되고, 고치면 다시 봐야 한다", async () => {
      const w = await setup();
      const report = await makeIncidentReport(w.recipient.id, { outcome: true });
      const section = {};
      await db
        .update(reports)
        .set({
          content: {
            summary: section,
            agency: section,
            recipient: { name: "가상대상자" },
            environment: section,
            accident: { accidentTypes: ["낙상"], place: "거실", occurredAt: "2026-12-08T10:00:00+09:00", cause: null, foundAt: "2026-12-08T10:01:00+09:00", foundBy: "카메라", timeline: [], actions: [], plan: null, hospital: null, guardianContactResult: null },
            evidence: section,
            judgement: section,
            result: section,
            guardian: section,
          },
        })
        .where(eq(reports.id, report.id));
      const preview = (audience: string) => request("GET", `/reports/${report.id}/previews?audience=${audience}`, w.social);
      expect((await preview("AGENCY")).status).toBe(200);
      expect((await approve(report.id, w.social)).body.error?.code).toBe("REPORT_PREVIEW_REQUIRED");
      expect((await preview("GUARDIAN")).status).toBe(200);
      expect((await patch(report.id, w.social, 1, [{ path: "accident.plan.text", text: "가상 향후계획" }])).status).toBe(200);
      expect((await approve(report.id, w.social)).body.error?.code).toBe("REPORT_PREVIEW_REQUIRED");
      await preview("AGENCY");
      await preview("GUARDIAN");
      expect((await approve(report.id, w.social)).status).toBe(200);
    });
  });

  describe("관리자 조회와 목록", () => {
    it("다른 기관 관리자에게는 상세가 404이고 목록에도 없다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      const [otherAgency] = await db.insert(agencies).values({ sido: "서울특별시", sigungu: "중구", name: "다른 기관", reportEmail: "other@example.test", phone: "02-111-1111" }).returning();
      const outsider = await makeUser("ADMIN");
      await db.update(users).set({ agencyId: otherAgency!.id }).where(eq(users.id, outsider.id));
      expect((await request("GET", `/reports/${report.id}`, outsider)).status).toBe(404);
      expect((await request("GET", "/reports", outsider)).body.data).toEqual([]);
    });

    it("관리자 상세에는 메모 원문·건강 상세·감지 근거·문장이 없고 열람이 감사 로그에 남는다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      const res = await request("GET", `/reports/${report.id}`, w.admin);
      expect(res.status).toBe(200);
      for (const field of ["summaryLine", "recommendations", "workSummary", "\"health\"", "medication", "emotion", "evidence", "anomalyReasons", "guardian", "건강 양호"]) {
        expect(res.raw).not.toContain(field);
      }
      expect(await auditsOf(report.id, "ADMIN_REPORT_VIEWED")).toHaveLength(1);
      expect((await request("GET", `/reports?recipientId=${w.recipient.id}`, w.admin)).status).toBe(200);
      expect(await auditsOf(report.id, "ADMIN_REPORT_VIEWED")).toHaveLength(2);
    });

    it("생성 중인 보고서는 줄에서 빠지고 건수로만 오며 상태는 여러 개를 고를 수 있다", async () => {
      const w = await setup();
      await makeReport(w.recipient.id, { status: "GENERATING", content: null, aiStatus: null });
      const approved = await makeReport(w.recipient.id, { status: "APPROVED" });
      const delivered = await makeReport(w.recipient.id, { status: "DELIVERED" });
      await makeReport(w.recipient.id);
      const all = await request("GET", "/reports", w.social);
      expect(all.body.data).toHaveLength(3);
      expect(all.body.meta).toMatchObject({ generatingCount: 1 });
      const tab = await request("GET", "/reports?status=APPROVED,DELIVERED", w.social);
      expect(tab.body.data.map((r: { id: string }) => r.id).sort()).toEqual([approved.id, delivered.id].sort());
    });
  });

  // ── 관리자 민감 항목 펼치기 (#154) ─────────────────────────────────────
  describe("관리자 민감 항목 펼치기", () => {
    const REASON = "가상민원확인사유7f3a";
    const sensitiveView = (reportId: string, user: User | null, payload?: object, instance?: FastifyInstance) =>
      request("POST", `/reports/${reportId}/sensitive-views`, user, instance, payload);
    const sensitiveAudits = async (reportId: string) =>
      (await auditsOf(reportId, "ADMIN_REPORT_VIEWED")).filter((row) => (row.detail as { via?: string }).via === "SENSITIVE_VIEW");

    /** 펼치기 감사 로그만 DB가 거부하게 합니다. 끝나면 지웁니다. */
    async function withBlockedSensitiveAudit(work: () => Promise<void>): Promise<void> {
      await pool.query(`CREATE OR REPLACE FUNCTION test_block_sensitive_audit() RETURNS trigger AS $$
        BEGIN IF NEW.detail->>'via' = 'SENSITIVE_VIEW' THEN RAISE EXCEPTION 'blocked by test'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
      await pool.query("CREATE TRIGGER test_block_sensitive_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION test_block_sensitive_audit()");
      try {
        await work();
      } finally {
        await pool.query("DROP TRIGGER IF EXISTS test_block_sensitive_audit ON audit_logs");
        await pool.query("DROP FUNCTION IF EXISTS test_block_sensitive_audit()");
      }
    }

    it("사유가 없거나 비었거나 공백뿐이면 400이고 감사 로그가 없다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      for (const payload of [undefined, {}, { reason: "" }, { reason: "   " }]) {
        const res = await sensitiveView(report.id, w.admin, payload);
        expect(res.status).toBe(400);
        expect(res.body.error?.code).toBe("VALIDATION_FAILED");
      }
      expect(await sensitiveAudits(report.id)).toHaveLength(0);
    });

    it("사회복지사·생활지원사·보호자 토큰은 사유가 있어도 403이고, 토큰이 없으면 401이다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      const guardian = await makeGuardian(w.recipient.id);
      for (const user of [w.social, w.careWorker, guardian]) {
        const res = await sensitiveView(report.id, user, { reason: REASON });
        expect(res.status).toBe(403);
        expect(res.raw).not.toContain("건강 양호");
      }
      expect((await sensitiveView(report.id, null, { reason: REASON })).status).toBe(401);
      expect(await sensitiveAudits(report.id)).toHaveLength(0);
    });

    it("사유를 넣으면 가린 구성이 돌아오고 사유·펼친 구성 이름이 든 감사 로그 한 줄이 남는다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      const res = await sensitiveView(report.id, w.admin, { reason: `  ${REASON}  ` });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ reportId: report.id, type: "DAILY", revision: 1, isMasked: false });
      expect(res.body.data.sections.summaryLine).toEqual({ text: "건강 양호", source: "AI" });
      expect(res.body.data.sections.overallStatus).toMatchObject({ health: "GOOD", medication: "TAKEN", emotion: "STABLE" });
      expect(Object.keys(res.body.data.sections).sort()).toEqual(["anomalies", "overallStatus", "recommendations", "summaryLine", "visitLogs"]);
      // 허용 목록 밖의 구성(머리말·보호자용 문장)은 펼쳐도 나가지 않는다.
      for (const text of ["건강하게 지내셨습니다", "일상 안전 확인", "\"guardian\"", "\"header\""]) expect(res.raw).not.toContain(text);
      const audits = await sensitiveAudits(report.id);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ actorId: w.admin.id, targetType: "REPORT", result: "SUCCESS" });
      expect(audits[0]!.detail).toEqual({ via: "SENSITIVE_VIEW", reason: REASON, items: ["summaryLine", "overallStatus", "visitLogs", "anomalies", "recommendations"] });
      expect(JSON.stringify(audits[0]!.detail)).not.toContain("건강 양호");
    });

    it("사건 보고서는 사건 보고서의 구성만 펼친다", async () => {
      const w = await setup();
      const report = await makeIncidentReport(w.recipient.id, { outcome: true });
      const res = await sensitiveView(report.id, w.admin, { reason: REASON });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ type: "INCIDENT", sections: { summary: { text: "가상 요약", source: "AI" } } });
      expect((await sensitiveAudits(report.id))[0]!.detail).toMatchObject({ items: ["summary", "accident", "evidence", "judgement", "result"] });
    });

    it("다른 기관 관리자는 404이고, 없는 보고서도 404이며 둘 다 감사 로그가 없다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      const [otherAgency] = await db.insert(agencies).values({ sido: "서울특별시", sigungu: "중구", name: "다른 기관2", reportEmail: "other2@example.test", phone: "02-111-2222" }).returning();
      const outsider = await makeUser("ADMIN");
      await db.update(users).set({ agencyId: otherAgency!.id }).where(eq(users.id, outsider.id));
      expect((await sensitiveView(report.id, outsider, { reason: REASON })).status).toBe(404);
      expect((await sensitiveView(randomUUID(), w.admin, { reason: REASON })).status).toBe(404);
      expect(await sensitiveAudits(report.id)).toHaveLength(0);
    });

    it("감사 로그 저장을 막으면 펼치기가 실패하고 가리지 않은 값이 돌아오지 않는다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      await withBlockedSensitiveAudit(async () => {
        const res = await sensitiveView(report.id, w.admin, { reason: REASON });
        expect(res.status).toBe(500);
        expect(res.body.data).toBeUndefined();
        for (const text of ["건강 양호", "summaryLine", "GOOD"]) expect(res.raw).not.toContain(text);
      });
      expect(await sensitiveAudits(report.id)).toHaveLength(0);
      // 막은 것을 풀면 다시 펼칠 수 있다.
      expect((await sensitiveView(report.id, w.admin, { reason: REASON })).status).toBe(200);
    });

    it("사유에 전화번호 모양이 있으면 400이고 값도 감사 로그도 없다", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      const res = await sensitiveView(report.id, w.admin, { reason: "보호자 010-1234-5678 요청" });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: "VALIDATION_FAILED", details: { fields: [{ field: "reason", reason: "PERSONAL_INFO" }] } });
      expect(res.raw).not.toContain("010-1234-5678");
      expect(res.raw).not.toContain("건강 양호");
      expect(await sensitiveAudits(report.id)).toHaveLength(0);
    });

    it("서버 로그에 사유와 펼친 내용이 없다(성공·감사 로그 실패 모두)", async () => {
      const w = await setup();
      const report = await makeReport(w.recipient.id);
      const lines: string[] = [];
      const captured = await makeApp({ logger: createLogger({ service: "test", level: "debug", write: (line) => void lines.push(line) }) });
      try {
        expect((await sensitiveView(report.id, w.admin, { reason: REASON }, captured)).status).toBe(200);
        await withBlockedSensitiveAudit(async () => {
          expect((await sensitiveView(report.id, w.admin, { reason: REASON }, captured)).status).toBe(500);
        });
      } finally {
        await captured.close();
      }
      expect(lines.length).toBeGreaterThan(0);
      const all = lines.join("\n");
      for (const text of [REASON, "건강 양호", "summaryLine"]) expect(all).not.toContain(text);
    });
  });

  // ── 전달 현황·재전송 (#143) ────────────────────────────────────────────
  describe("전달 현황과 재전송", () => {
    const { reportDeliveries } = schema;

    async function failedReport() {
      const w = await setup();
      const report = await makeReport(w.recipient.id, { status: "DELIVERY_FAILED" });
      const guardian = await makeUser("GUARDIAN");
      await db.insert(guardians).values({ recipientId: w.recipient.id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
      const [agencyRow, guardianRow] = await db
        .insert(reportDeliveries)
        .values([
          { reportId: report.id, audience: "AGENCY", channel: "EMAIL", agencyId, status: "DELIVERY_FAILED", lastError: "MAIL_SEND_FAILED", attemptCount: 3, attachmentStorageKey: "reports/x/agency-1.pdf" },
          { reportId: report.id, audience: "GUARDIAN", channel: "APP_PUSH", guardianUserId: guardian.id, status: "DELIVERED", attemptCount: 1, deliveredAt: new Date() },
        ])
        .returning();
      return { ...w, report, agencyRow: agencyRow!, guardianRow: guardianRow! };
    }
    const resend = (reportId: string, user: User, payload?: object) => request("POST", `/reports/${reportId}/deliveries`, user, app, payload);

    it("배정된 사회복지사만 보고, 응답에 메일 주소가 없다", async () => {
      const t = await failedReport();
      const res = await request("GET", `/reports/${t.report.id}/deliveries`, t.social);
      expect(res.status).toBe(200);
      expect(res.body.data.items.map((item: { audience: string; failureReason: string | null; hasAttachment: boolean; resendRemaining: number }) => [item.audience, item.failureReason, item.hasAttachment, item.resendRemaining])).toEqual([
        ["AGENCY", "MAIL_SEND_FAILED", true, config.report.resend_max_count],
        ["GUARDIAN", null, false, config.report.resend_max_count],
      ]);
      expect(res.raw).not.toContain("agency@example.test");
      for (const user of [t.otherSocial, t.careWorker, t.admin]) {
        expect((await request("GET", `/reports/${t.report.id}/deliveries`, user)).status).toBe(user === t.otherSocial ? 404 : 403);
        expect((await resend(t.report.id, user)).status).toBe(user === t.otherSocial ? 404 : 403);
      }
    });

    it("실패한 줄만 다시 보내고, 본문의 수신 주소는 쓰지 않으며, 받는 사람마다 4번째는 409다", async () => {
      const t = await failedReport();
      for (let round = 1; round <= config.report.resend_max_count; round += 1) {
        const res = await resend(t.report.id, t.social, { email: "other@example.test" });
        expect(res.body.data).toEqual({ status: "DELIVERY_FAILED", resendCount: 1 });
        // 보내는 중에는 다시 보낼 것이 없습니다.
        expect((await resend(t.report.id, t.social)).status).toBe(409);
        await db.update(reportDeliveries).set({ status: "DELIVERY_FAILED" }).where(eq(reportDeliveries.id, t.agencyRow.id));
      }
      const last = await resend(t.report.id, t.social);
      expect(last.status).toBe(409);
      expect(last.body.error?.code).toBe("REPORT_STATUS_CONFLICT");

      const rows = await db.select().from(reportDeliveries).where(eq(reportDeliveries.reportId, t.report.id));
      expect(rows.find((row) => row.id === t.guardianRow.id)).toMatchObject({ status: "DELIVERED", resendCount: 0 });
      const queued = await deliverRows(t.report.id);
      expect(queued.map((row) => (row.envelope as { idempotencyKey: string }).idempotencyKey).sort()).toEqual(
        Array.from({ length: config.report.resend_max_count }, (_, i) => `REPORT_DELIVER:${t.report.id}:${i + 2}`),
      );
      expect(JSON.stringify(queued)).not.toContain("other@example.test");
      const logs = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "REPORT_RESENT"), eq(auditLogs.targetId, t.report.id)));
      expect(logs).toHaveLength(config.report.resend_max_count);
    });

    it("연결이 끊기거나 계정이 정지·삭제된 보호자에게는 다시 보내지 않는다", async () => {
      for (const change of [{ status: "SUSPENDED" as const }, { deletedAt: new Date() }, null]) {
        const t = await failedReport();
        await db.update(reportDeliveries).set({ status: "DELIVERY_FAILED" }).where(eq(reportDeliveries.id, t.guardianRow.id));
        const userId = t.guardianRow.guardianUserId!;
        if (change) await db.update(users).set(change).where(eq(users.id, userId));
        else await db.update(guardians).set({ unlinkedAt: new Date() }).where(eq(guardians.userId, userId));
        expect((await resend(t.report.id, t.social)).body.data).toEqual({ status: "DELIVERY_FAILED", resendCount: 1 });
      }
    });

    it("DELIVERY_FAILED가 아니면 재전송은 409다", async () => {
      const w = await setup();
      for (const status of ["PENDING_REVIEW", "APPROVED", "DELIVERED"] as const) {
        const report = await makeReport(w.recipient.id, { status });
        expect((await resend(report.id, w.social)).status).toBe(409);
      }
    });

    it("기관 PDF는 배정된 사회복지사만 받고 열람이 남는다", async () => {
      const t = await failedReport();
      const res = await request("GET", `/report-deliveries/${t.agencyRow.id}/attachment`, t.social);
      expect(res.status === 200 ? res.raw : res.status).toBe("%PDF-fake");
      expect((await request("GET", `/report-deliveries/${t.agencyRow.id}/attachment`, t.otherSocial)).status).toBe(404);
      expect((await request("GET", `/report-deliveries/${t.guardianRow.id}/attachment`, t.social)).status).toBe(404);
      const logs = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "REPORT_VIEWED"), eq(auditLogs.targetId, t.report.id)));
      expect(logs.some((log) => (log.detail as { view?: string }).view === "ATTACHMENT")).toBe(true);
    });
  });

  // ── 보호자 열람 (#145, 명세 04 F-RPT-09) ─────────────────────────────────
  describe("보호자 열람", () => {
    const FORBIDDEN = ["byCamera", "header", "modelName", "anomalyReasons", "evidence", "version", "judgement", "environment", "내부 원인"];

    async function world() {
      const w = await setup();
      const guardian = await makeGuardian(w.recipient.id);
      const report = await makeReport(w.recipient.id, { status: "DELIVERED" });
      await deliverTo(report.id, guardian.id);
      return { ...w, guardian, report };
    }

    it("전달된 보호자용 전달본만 새 글로 보이고, 전달 전·발송 중·실패·남의 전달 건은 없다", async () => {
      const w = await world();
      const another = await makeGuardian(w.recipient.id);
      const hidden = [
        await makeReport(w.recipient.id, { status: "PENDING_REVIEW" }),
        await makeReport(w.recipient.id, { status: "APPROVED" }),
        await makeReport(w.recipient.id, { status: "APPROVED" }),
        await makeReport(w.recipient.id, { status: "DELIVERY_FAILED" }),
        await makeReport(w.recipient.id, { status: "DELIVERED" }),
      ];
      await deliverTo(hidden[2]!.id, w.guardian.id, "PENDING");
      await deliverTo(hidden[3]!.id, w.guardian.id, "DELIVERY_FAILED");
      await deliverTo(hidden[4]!.id, another.id);

      const res = await request("GET", "/reports", w.guardian);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([
        {
          id: w.report.id,
          type: "DAILY",
          date: w.report.reportDate,
          summaryLine: "건강하게 지내셨습니다.",
          recipient: { id: w.recipient.id, name: RECIPIENT_NAME },
          isTest: true,
          isNew: true,
        },
      ]);
      GuardianReportListItem.parse(res.body.data[0]);
      for (const report of hidden) expect((await request("GET", `/reports/${report.id}`, w.guardian)).status).toBe(404);
    });

    it("상세는 허용 항목만 주고, 처음 열람 시각과 열람 감사 로그가 남아 새 글 표시가 사라진다", async () => {
      const w = await world();
      const first = await request("GET", `/reports/${w.report.id}`, w.guardian);
      expect(first.status).toBe(200);
      const detail = GuardianReportDetail.parse(first.body.data);
      expect(detail.copy.agency).toEqual({ name: "테스트 기관", phone: "02-000-0000" });
      for (const word of FORBIDDEN) expect(first.raw).not.toContain(word);
      const readAt = await readAtOf(w.report.id);
      expect(readAt).not.toBeNull();
      expect((await viewAudits(w.report.id)).length).toBe(1);

      expect((await request("GET", `/reports/${w.report.id}`, w.guardian)).status).toBe(200);
      expect(await readAtOf(w.report.id)).toEqual(readAt);
      expect((await viewAudits(w.report.id)).length).toBe(2);
      expect((await request("GET", "/reports", w.guardian)).body.data[0].isNew).toBe(false);

      const deliveries = await request("GET", `/reports/${w.report.id}/deliveries`, w.social);
      expect(deliveries.body.data.items[0].readAt).toBe(readAt!.toISOString());
    });

    it("다른 대상자의 보고서와 연결이 끊긴 대상자의 보고서는 404이고 목록에서 빠진다", async () => {
      const w = await world();
      const other = await world();
      const stranger = await request("GET", `/reports/${other.report.id}`, w.guardian);
      expect(stranger.status).toBe(404);
      expect(stranger.body.error?.code).toBe("RESOURCE_NOT_FOUND");
      expect((await request("GET", `/reports?recipientId=${other.recipient.id}`, w.guardian)).status).toBe(404);

      await db.update(guardians).set({ unlinkedAt: new Date() }).where(eq(guardians.userId, w.guardian.id));
      expect((await request("GET", "/reports", w.guardian)).body.data).toEqual([]);
      expect((await request("GET", `/reports/${w.report.id}`, w.guardian)).status).toBe(404);
      expect(await readAtOf(w.report.id)).toBeNull();
    });

    it("사건 보고서는 쉬운 말 전달본이고 날짜는 감지한 날(KST)이다. 쪽을 넘겨도 빠지지 않는다", async () => {
      const w = await world();
      const incident = await makeIncidentReport(w.recipient.id, { outcome: true });
      await db
        .update(reports)
        .set({
          status: "DELIVERED",
          content: {
            summary: { text: "가상 요약", source: "AI" },
            agency: {},
            recipient: { name: "가상대상자" },
            environment: {},
            accident: {
              accidentTypes: ["FALL"],
              place: "거실",
              occurredAt: "2026-12-10T16:00:00.000Z",
              cause: "내부 원인",
              foundAt: "2026-12-10T16:00:00.000Z",
              foundBy: "감지기",
              timeline: [],
              actions: [],
              plan: null,
              hospital: null,
              guardianContactResult: null,
            },
            evidence: {},
            judgement: {},
            result: {},
            guardian: { summaryLine: "넘어지신 것을 확인했습니다." },
          },
        })
        .where(eq(reports.id, incident.id));
      await db.update(incidents).set({ detectedAt: new Date("2026-12-10T16:00:00.000Z") }).where(eq(incidents.id, incident.incidentId!));
      await deliverTo(incident.id, w.guardian.id);

      const res = await request("GET", `/reports/${incident.id}`, w.guardian);
      expect(res.status).toBe(200);
      const detail = GuardianReportDetail.parse(res.body.data);
      expect(detail.date).toBe("2026-12-11");
      expect(detail.copy).toMatchObject({ summaryLine: "넘어지신 것을 확인했습니다.", place: "거실" });
      for (const word of FORBIDDEN) expect(res.raw).not.toContain(word);

      const page1 = await request("GET", "/reports?limit=1", w.guardian);
      const page2 = await request("GET", `/reports?limit=1&cursor=${encodeURIComponent(page1.body.meta!.nextCursor!)}`, w.guardian);
      expect([...page1.body.data, ...page2.body.data].map((row: { id: string }) => row.id).sort()).toEqual([w.report.id, incident.id].sort());
      expect(page2.body.meta!.nextCursor).toBeNull();
    });

    it("보완 요청 목록은 보호자에게 403이다", async () => {
      const w = await world();
      expect((await request("GET", "/reports?supplement=true", w.guardian)).status).toBe(403);
    });
  });
});
