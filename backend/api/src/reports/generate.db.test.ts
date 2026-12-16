import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger, loadConfig } from "@ai-care/shared";
import { createMockLlm } from "@ai-care/shared/documents";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox, processQueueMessage } from "@ai-care/shared/queue";
import { createDailyReportHandler, mockDailyReportResponder } from "@ai-care/shared/reports";
import { GenerateArgsError, generateDailyReport, parseGenerateArgs } from "./generate.js";

// 이슈 #116 중간발표 완료 조건: 날짜와 대상자로 명령을 부르면 그날 일일 리포트가 1건 생기고, 다시 불러도 2건이 되지 않는다.
// 명령 본체(`generateDailyReport`) → 보고서 큐 메시지 → 보고서 처리기(가짜 LLM)까지 한 흐름으로 봅니다. `TEST_DB_URL`이 있을 때만 DB 부분이 돕니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const logger = createLogger({ service: "test", write: () => undefined });
const { agencies, recipients, reports, users, visitLogs } = schema;

describe("report:generate 인자", () => {
  it("pnpm이 넘기는 --를 건너뛰고 대상자 번호·날짜를 읽는다(판 번호는 기본 1)", () => {
    expect(parseGenerateArgs(["--", "--recipient", "TEST-S01", "--date", "2026-12-09"])).toEqual({ recipientCode: "TEST-S01", date: "2026-12-09", revision: 1 });
    expect(parseGenerateArgs(["--recipient=TEST-S01", "--date=2026-12-09", "--revision=2"])).toEqual({ recipientCode: "TEST-S01", date: "2026-12-09", revision: 2 });
  });

  it("빠졌거나 틀린 인자는 사용법과 함께 거절한다", () => {
    for (const argv of [[], ["--recipient", "TEST-S01"], ["--date", "2026-12-09"], ["--recipient", "A", "--date", "2026-13-40"], ["--recipient", "A", "--date", "12/09"], ["--recipient", "A", "--date", "2026-12-09", "--revision", "0"], ["--recipient", "A", "--date"], ["--x", "1"]]) {
      expect(() => parseGenerateArgs(argv)).toThrow(GenerateArgsError);
    }
  });
});

describe.skipIf(!TEST_DB_URL)("report:generate → REPORT_GENERATE → 일일 리포트 (#116)", () => {
  let pool: pg.Pool;
  let dbName: string;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let recipientId: string;
  let visitLogId: string;
  const sent: Array<{ queue: string; body: string }> = [];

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
    const [agency] = await db.insert(agencies).values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" }).returning();
    const [worker] = await db
      .insert(users)
      .values({ loginId: `w-${randomUUID()}`, passwordHash: "argon2id$test", name: "가상지원사A", phoneEnc: "test-only", role: "CARE_WORKER", status: "ACTIVE", agencyId: agency!.id, termsVersion: "v1", termsAgreedAt: new Date() })
      .returning();
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: "TEST-S01",
        name: "가상대상자01",
        birthDate: "1940-01-01",
        gender: "F",
        addressRegion: "서울특별시 종로구 테스트동",
        addressDetailEnc: "test-only",
        phoneEnc: "test-only",
        agencyId: agency!.id,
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
    recipientId = recipient!.id;
    const [log] = await db
      .insert(visitLogs)
      .values({ recipientId, careWorkerId: worker!.id, schemaVersion: "0.2-draft", status: "CONFIRMED", source: "PDF", visitDate: "2026-12-09", startTime: "10:00", endTime: "10:40", serviceType: "VISIT", health: "GOOD", mealStatus: "CONFIRMED", mealCount: 2, medication: "TAKEN", emotion: "STABLE", specialNote: "NONE", confirmedAt: new Date() })
      .returning();
    visitLogId = log!.id;
  });

  afterAll(async () => {
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  it("명령을 두 번 불러도 그날 일일 리포트는 1건이다", async () => {
    const outbox = createOutbox({ db, sqs: { send: async (queue, body) => void sent.push({ queue, body }) }, config: config.outbox, logger });
    const first = await generateDailyReport({ db, outbox }, { recipientCode: "TEST-S01", date: "2026-12-09", revision: 1 });
    const second = await generateDailyReport({ db, outbox }, { recipientCode: "TEST-S01", date: "2026-12-09", revision: 1 });
    expect(first.idempotencyKey).toBe(`REPORT_GENERATE:DAILY:${recipientId}:2026-12-09:1`);
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(sent.map((entry) => entry.queue)).toEqual(["REPORT", "REPORT"]);

    const handler = createDailyReportHandler({ db, llm: createMockLlm({ DAILY_REPORT: mockDailyReportResponder }), generateRetryCount: config.report.generate_retry_count, logger });
    for (const { body } of sent) {
      await processQueueMessage({ db, sqs: { delete: async () => undefined }, queue: "REPORT", handler, logger }, { sqsMessageId: randomUUID(), receiptHandle: "h", body, receiveCount: 1 });
    }
    const rows = await db.select().from(reports).where(eq(reports.recipientId, recipientId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "DAILY", reportDate: "2026-12-09", status: "PENDING_REVIEW", aiStatus: "OK", modelName: "mock" });
    expect(JSON.stringify(rows[0]!.content)).toContain(visitLogId);
  });

  it("없는 대상자 번호는 거절한다", async () => {
    const outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger });
    await expect(generateDailyReport({ db, outbox }, { recipientCode: "NO-SUCH", date: "2026-12-09", revision: 1 })).rejects.toThrow(GenerateArgsError);
  });
});
