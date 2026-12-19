import { randomBytes, randomUUID } from "node:crypto";
import { DailyReportContent, ReportRegenerationResponse, idempotencyKey } from "@ai-care/contracts";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createMockLlm } from "@ai-care/shared/documents";
import { createEnvelope, createOutbox, processQueueMessage, type Outbox } from "@ai-care/shared/queue";
import { createReportGenerateHandler, mockDailyReportResponder, mockIncidentReportResponder } from "@ai-care/shared/reports";
import { buildApp } from "../app.js";

// 보고서 재생성 (명세 04 F-RPT-10, 1장 4-3 `PENDING_REVIEW` → `GENERATING`, 이슈 #188)의 완료 조건을 실제 PostgreSQL로 확인합니다.
// 사람·본문은 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const DATE = "2026-12-01";
const EDITED = "사회복지사가 고친 가상 요약입니다.";

const { agencies, incidentActions, incidents, outboxMessages, recipientAssignments, recipients, reportRevisions, reports, users, visitLogs } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type User = typeof users.$inferSelect;
type Handler = Parameters<typeof processQueueMessage>[0]["handler"];
type ReportStatus = (typeof reports.$inferSelect)["status"];

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string };
}

const content = DailyReportContent.parse({
  header: { who: "가상대상자", when: DATE, where: ["거실"], what: "일일 케어 리포트", how: "카메라 감지", why: "일상 안전 확인" },
  summaryLine: { text: "건강 양호", source: "AI" },
  overallStatus: { activity: "NORMAL", health: "GOOD", meal: "CONFIRMED", mealCount: 2, medication: "TAKEN", emotion: "STABLE" },
  activity: { postureMinutes: { standing: 1, sitting: 1, lying: 1, absent: 1 }, byCamera: [], hourly: [], baseline: null },
  visitLogs: [],
  anomalies: [],
  incidents: [],
  recommendations: [],
  guardian: { summaryLine: "건강하게 지내셨습니다.", recommendations: [] },
});

describe.skipIf(!TEST_DB_URL)("보고서 재생성 (#188)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let outbox: Outbox;
  let app: FastifyInstance;
  let agencyId: string;
  const logger = createLogger({ service: "test", write: () => undefined });
  const handler = () =>
    createReportGenerateHandler({
      db,
      llm: createMockLlm({ DAILY_REPORT: mockDailyReportResponder, INCIDENT_REPORT: mockIncidentReportResponder }),
      generateRetryCount: config.report.generate_retry_count,
      fall: config.fall,
      logger,
    }) as Handler;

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
    const [agency] = await db.insert(agencies).values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" }).returning();
    agencyId = agency!.id;
    app = await buildApp({ logger, checkDatabase: async () => undefined, reports: { db, outbox, jwtSecret: SECRET, logger } });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  async function makeUser(role: Role): Promise<User> {
    const [user] = await db
      .insert(users)
      .values({ role, loginId: `u${randomBytes(6).toString("hex")}`, passwordHash: "x", name: `가상사용자${randomBytes(2).toString("hex")}`, agencyId, status: "ACTIVE", phoneEnc: "enc:phone", termsVersion: "v1", termsAgreedAt: new Date() })
      .returning();
    return user!;
  }

  /** 대상자 1명, 배정된 사회복지사·생활지원사, 그날 안부확인 1건. 일일 리포트는 `status`로 만듭니다. */
  async function setup(status: ReportStatus = "PENDING_REVIEW") {
    const [recipient] = await db
      .insert(recipients)
      .values({ agencyId, name: "가상대상자이영희", recipientCode: `TEST-${randomBytes(4).toString("hex")}`, birthDate: "1940-01-01", gender: "여", addressRegion: "가상시 가상구 가상동", addressDetailEnc: "enc:a", phoneEnc: "enc:p", careGroup: "INTENSIVE", benefitType: "BASIC", isSpecializedSupport: false, serviceStartDate: "2026-01-01", emergencyContactsEnc: "enc:e", sleepStart: "22:00", sleepEnd: "06:00", status: "ACTIVE", isGuardianAlertEnabled: true } as typeof recipients.$inferInsert)
      .returning();
    const [social, writer] = [await makeUser("SOCIAL_WORKER"), await makeUser("CARE_WORKER")];
    for (const user of [social, writer]) await db.insert(recipientAssignments).values({ recipientId: recipient!.id, userId: user.id });
    await db.insert(visitLogs).values({ recipientId: recipient!.id, careWorkerId: writer.id, schemaVersion: "0.2-draft", status: "CONFIRMED", source: "FORM", visitDate: DATE, startTime: "10:00", serviceType: "VISIT", memo: "산책했습니다.", confirmedAt: new Date() });
    const [report] = await db.insert(reports).values({ type: "DAILY", recipientId: recipient!.id, reportDate: DATE, status, content, isTest: true }).returning();
    return { recipient: recipient!, social, writer, report: report! };
  }

  async function request(method: "GET" | "POST" | "PATCH", path: string, user: User, body?: unknown) {
    const { token } = issueAccessToken({ userId: user.id, role: user.role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min });
    const res = await app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { payload: body as object }) });
    return { status: res.statusCode, body: res.json() as Body };
  }

  const reportOf = async (id: string) => (await db.select().from(reports).where(eq(reports.id, id)))[0]!;
  const generateJobs = async (key: string) => (await db.select().from(outboxMessages).where(eq(outboxMessages.messageType, "REPORT_GENERATE"))).filter((row) => JSON.stringify(row.envelope).includes(key));
  const revisionsOf = async (reportId: string) => db.select().from(reportRevisions).where(eq(reportRevisions.reportId, reportId));
  async function consume(envelope: unknown) {
    return processQueueMessage({ db, sqs: { delete: async () => undefined }, queue: "REPORT", handler: handler(), logger }, { sqsMessageId: randomUUID(), receiptHandle: "h", body: JSON.stringify(envelope), receiveCount: 1 });
  }

  it("다시 생성하면 고친 본문은 이전 판으로 남고, 새 판은 고친 내용 없이 PENDING_REVIEW로 올라온다", async () => {
    const w = await setup();
    const edited = await request("PATCH", `/reports/${w.report.id}`, w.social, { version: w.report.version, changes: [{ path: "summaryLine.text", text: EDITED }] });
    expect(edited.status).toBe(200);

    const res = await request("POST", `/reports/${w.report.id}/regeneration`, w.social);
    expect(res.status).toBe(200);
    expect(ReportRegenerationResponse.parse(res.body.data)).toMatchObject({ id: w.report.id, status: "GENERATING", revision: 2 });
    expect(Object.keys(res.body.data).sort()).toEqual(["id", "revision", "status"]);
    expect(await reportOf(w.report.id)).toMatchObject({ status: "GENERATING", revision: 2, content: null });
    // 생성 중에 다시 누르면 409이고 작업이 하나 더 생기지 않는다.
    expect((await request("POST", `/reports/${w.report.id}/regeneration`, w.social)).body.error?.code).toBe("REPORT_STATUS_CONFLICT");

    const jobs = await generateJobs(w.recipient.id);
    expect(jobs.map((row) => (row.envelope as { idempotencyKey: string }).idempotencyKey)).toEqual([`REPORT_GENERATE:DAILY:${w.recipient.id}:${DATE}:2`]);
    expect(await consume(jobs[0]!.envelope)).toBe("PROCESSED");

    const after = await reportOf(w.report.id);
    expect(after).toMatchObject({ status: "PENDING_REVIEW", revision: 2 });
    expect(JSON.stringify(after.content)).not.toContain(EDITED);
    const revisions = await revisionsOf(w.report.id);
    expect(revisions.map((row) => `${row.revision}:${row.reason}`).sort()).toEqual(["1:EDITED", "1:REGENERATED", "2:GENERATED"]);
    const kept = revisions.find((row) => row.reason === "REGENERATED")!;
    expect(kept.createdBy).toBe(w.social.id);
    expect(JSON.stringify(kept.content)).toContain(EDITED);
    // 판 목록 API에서도 이전 판이 보인다.
    const listed = (await request("GET", `/reports/${w.report.id}/revisions`, w.social)).body.data.items as Array<{ revision: number; reason: string }>;
    expect(listed.map((row) => `${row.revision}:${row.reason}`)).toContain("1:REGENERATED");
  });

  it("\"입력이 바뀜\"이 켜진 보고서는 승인이 409이고, 다시 생성하면 표시가 꺼져 새 판을 승인할 수 있다 (#972)", async () => {
    const w = await setup();
    await db.update(reports).set({ isInputChanged: true }).where(eq(reports.id, w.report.id));
    const blocked = await request("POST", `/reports/${w.report.id}/approval`, w.social);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error?.code).toBe("REPORT_INPUT_CHANGED");

    expect((await request("POST", `/reports/${w.report.id}/regeneration`, w.social)).status).toBe(200);
    expect(await reportOf(w.report.id)).toMatchObject({ status: "GENERATING", isInputChanged: false });
    const [job] = await generateJobs(w.recipient.id);
    expect(await consume(job!.envelope)).toBe("PROCESSED");
    expect(await reportOf(w.report.id)).toMatchObject({ status: "PENDING_REVIEW", revision: 2, isInputChanged: false });

    const approved = await request("POST", `/reports/${w.report.id}/approval`, w.social);
    expect(approved.status).toBe(200);
    expect((await reportOf(w.report.id)).status).toBe("APPROVED");
  });

  it.each(["GENERATING", "APPROVED", "DELIVERED", "DELIVERY_FAILED"] as const)("%s 보고서는 다시 생성할 수 없다(409)", async (status) => {
    const w = await setup(status);
    const res = await request("POST", `/reports/${w.report.id}/regeneration`, w.social);
    expect(res.status).toBe(409);
    expect(res.body.error?.code).toBe("REPORT_STATUS_CONFLICT");
    expect(await reportOf(w.report.id)).toMatchObject({ status, revision: 1 });
    expect(await generateJobs(w.recipient.id)).toHaveLength(0);
  });

  it("생활지원사, 배정되지 않은 사회복지사, 보호자가 검토 대기 보고서를 다시 생성하면 403이고 아무것도 바뀌지 않는다", async () => {
    const w = await setup();
    const stranger = await makeUser("SOCIAL_WORKER");
    const guardian = await makeUser("GUARDIAN");
    const byWriter = await request("POST", `/reports/${w.report.id}/regeneration`, w.writer);
    expect(byWriter.status).toBe(403);
    expect(byWriter.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
    const byStranger = await request("POST", `/reports/${w.report.id}/regeneration`, stranger);
    expect(byStranger.status).toBe(403);
    expect(byStranger.body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
    expect((await request("POST", `/reports/${w.report.id}/regeneration`, guardian)).status).toBe(403);
    expect(await reportOf(w.report.id)).toMatchObject({ status: "PENDING_REVIEW", revision: 1 });
    expect(await revisionsOf(w.report.id)).toHaveLength(0);
    expect(await generateJobs(w.recipient.id)).toHaveLength(0);
  });

  describe("사건 보고서", () => {
    async function incidentReport(fields: Partial<typeof incidents.$inferInsert> = {}) {
      const w = await setup("APPROVED");
      const at = new Date("2026-12-09T01:00:00Z");
      const [incident] = await db
        .insert(incidents)
        .values({
          displayNo: `FALL-${randomUUID().slice(0, 12)}`,
          recipientId: w.recipient.id,
          type: "FALL",
          status: "RESOLVED",
          escalationMode: "CHAIN",
          isTest: true,
          traceId: "trace-incident",
          sourceEventId: randomUUID(),
          detectedAt: at,
          receivedAt: at,
          score: 82,
          verification: "OK",
          closedAt: new Date(at.getTime() + 150_000),
          closedBy: w.writer.id,
          closeMethod: "VISIT",
          ...fields,
        })
        .returning();
      await db.insert(incidentActions).values({ incidentId: incident!.id, userId: w.writer.id, actionType: "ON_SITE", closeMethod: "VISIT", memo: "가상 확인", clientRequestId: randomUUID(), actedAt: new Date(at.getTime() + 150_000) });
      // 판 1은 생성 처리기로 만듭니다.
      await outbox.transaction((ctx) =>
        ctx.enqueue({
          queue: "REPORT",
          message: createEnvelope({
            type: "REPORT_GENERATE",
            idempotencyKey: idempotencyKey.reportGenerateIncident(incident!.id, 1),
            traceId: "trace-report",
            incidentId: incident!.id,
            payload: { reportType: "INCIDENT", incidentId: incident!.id, revision: 1 },
          }),
        }),
      );
      const [job] = await generateJobs(`REPORT_GENERATE:INCIDENT:${incident!.id}:1`);
      expect(await consume(job!.envelope)).toBe("PROCESSED");
      const [report] = await db.select().from(reports).where(eq(reports.incidentId, incident!.id));
      expect(report).toMatchObject({ type: "INCIDENT", status: "PENDING_REVIEW", revision: 1 });
      return { ...w, incident: incident!, report: report! };
    }

    it("SW-031에서 다시 생성하면 새 판이 만들어지고 이전 판이 남는다", async () => {
      const w = await incidentReport();
      const res = await request("POST", `/reports/${w.report.id}/regeneration`, w.social);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ status: "GENERATING", revision: 2 });
      const jobs = await generateJobs(`REPORT_GENERATE:INCIDENT:${w.incident.id}:2`);
      expect(jobs).toHaveLength(1);
      expect(await consume(jobs[0]!.envelope)).toBe("PROCESSED");
      expect(await reportOf(w.report.id)).toMatchObject({ status: "PENDING_REVIEW", revision: 2 });
      const revisions = await revisionsOf(w.report.id);
      expect(revisions.map((row) => `${row.revision}:${row.reason}`).sort()).toEqual(["1:GENERATED", "1:REGENERATED", "2:GENERATED"]);
    });

    it("보고서가 나온 뒤 사건이 오탐으로 바뀌었으면 다시 생성할 수 없다(409)", async () => {
      const w = await incidentReport();
      await db.update(incidents).set({ status: "DISMISSED" }).where(eq(incidents.id, w.incident.id));
      const res = await request("POST", `/reports/${w.report.id}/regeneration`, w.social);
      expect(res.status).toBe(409);
      expect(await reportOf(w.report.id)).toMatchObject({ status: "PENDING_REVIEW", revision: 1 });
      expect(await db.select().from(reportRevisions).where(and(eq(reportRevisions.reportId, w.report.id), eq(reportRevisions.reason, "REGENERATED")))).toHaveLength(0);
    });
  });
});
