import { idempotencyKey } from "@ai-care/contracts";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { migrateUp } from "../db/migrate.js";
import { documents, recipients, reports, users, visitLogs } from "../db/schema/index.js";
import { loadConfig } from "../config/load.js";
import { createTempDatabase, TEST_DB_URL, type TempDatabase } from "../db/test-db.js";
import { createLogger } from "../logger.js";
import { processQueueMessage } from "../queue/consumer.js";
import { createEnvelope } from "../queue/envelope.js";
import { createRecipient, createUser, testDb, type TestDb } from "../queue/test-fixtures.js";
import { createDailyReportHandler } from "../reports/daily-handler.js";
import { mockDailyReportResponder } from "../reports/mock-daily.js";
import { GUARDIAN_REPORT_SYSTEM_PROMPT } from "../reports/prompt.js";
import { createFakeDeepseekFetch, DEEPSEEK_TEST_ENV } from "./deepseek-fake.js";
import { createDocumentExtractHandler } from "./extract-handler.js";
import { createLlmFromEnv, type LlmClient } from "./llm.js";
import { mockDocumentExtractResponder } from "./mock-extractor.js";
import { createMemoryDocumentStorage, documentKeys } from "./storage.js";

// DeepSeek 경로에서도 외부로 나가는 HTTP 본문에는 가명 처리된 글만 있다(명세 01장 S2, 가이드 4 "LLM 프롬프트에는 실명 대신 가명·ID").
// 환경변수(`LLM_PROVIDER=deepseek`)로 만든 실제 클라이언트에 가짜 `fetch`만 끼워, 보낸 바이트를 그대로 검사합니다. 시험마다 임시 DB.

const EVAL = new URL("../../../../eval/", import.meta.url);
const pdf = (id: string) => new Uint8Array(readFileSync(new URL(`inputs/${id}.pdf`, EVAL)));
const logger = createLogger({ service: "test", write: () => undefined });
const NAMES = ["가상대상자01", "가상지원사A", "가상대상자03", "가상지원사C"];

describe.skipIf(!TEST_DB_URL)("DeepSeek 경로의 가명 처리 (문서 추출·일일 보고서)", () => {
  let tmp: TempDatabase;
  let db: TestDb;
  let careWorkerId: string;
  let agencyId: string;

  beforeAll(async () => {
    tmp = await createTempDatabase(TEST_DB_URL as string);
    await migrateUp(tmp.pool);
    db = testDb(tmp.pool);
    const { agency, user } = await createUser(db);
    await db.update(users).set({ name: "가상지원사A" }).where(eq(users.id, user.id));
    careWorkerId = user.id;
    agencyId = agency.id;
  });
  afterAll(async () => {
    await tmp?.drop();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function deepseek(): { llm: LlmClient; rawBodies: () => string[] } {
    const fake = createFakeDeepseekFetch((request) => (request.task === "DOCUMENT_EXTRACT" ? mockDocumentExtractResponder(request) : mockDailyReportResponder(request)));
    vi.stubGlobal("fetch", fake.fetch);
    const llm = createLlmFromEnv(DEEPSEEK_TEST_ENV, { timeoutSec: 5, mockResponders: {} });
    if (!llm) {
      throw new Error("DeepSeek 클라이언트가 만들어지지 않음");
    }
    return { llm, rawBodies: () => fake.calls.map((call) => call.rawBody) };
  }

  /** 문서 속 대상자 번호(TEST-S01)와 맞출 때만 `code`를 그대로 씁니다. 번호는 겹치면 안 되므로 나머지는 뒤에 임의 값을 붙입니다. */
  async function newRecipient(code = `TEST-S01-${randomUUID().slice(0, 6)}`) {
    const recipient = await createRecipient(db, agencyId);
    await db.update(recipients).set({ name: "가상대상자01", recipientCode: code }).where(eq(recipients.id, recipient.id));
    return recipient.id;
  }

  /** JSON 문자열 속 한글은 `\uXXXX`로 바뀔 수 있으므로 원래 글자와 이스케이프한 글자 모두 없는지 봅니다. */
  function expectNoNames(rawBody: string) {
    for (const name of NAMES) {
      expect(rawBody).not.toContain(name);
      expect(JSON.stringify(JSON.parse(rawBody))).not.toContain(name);
    }
  }

  it("문서 추출: 보낸 본문에 등록 이름·문서 속 이름이 없고 EXTRACTED로 끝난다", async () => {
    const recipientId = await newRecipient("TEST-S01");
    const { llm, rawBodies } = deepseek();
    const storage = createMemoryDocumentStorage();
    const documentId = randomUUID();
    const bytes = pdf("N03");
    await storage.put(documentKeys.original(documentId), bytes, "application/pdf");
    await db.insert(documents).values({ id: documentId, recipientId, uploadedBy: careWorkerId, storageKey: documentKeys.original(documentId), fileSize: bytes.byteLength, status: "UPLOADED" });

    const handler = createDocumentExtractHandler({ db, storage, llm, logger, outbox: { publishNow: async () => undefined } });
    const message = createEnvelope({ type: "DOCUMENT_EXTRACT", idempotencyKey: idempotencyKey.documentExtract(documentId), traceId: "trace-ds", payload: { documentId } });
    const outcome = await processQueueMessage(
      { db, sqs: { delete: async () => undefined }, queue: "REPORT", handler, logger },
      { sqsMessageId: randomUUID(), receiptHandle: "h", body: JSON.stringify(message), receiveCount: 1 },
    );

    expect(outcome).toBe("PROCESSED");
    expect(rawBodies().length).toBeGreaterThan(0);
    for (const raw of rawBodies()) {
      expectNoNames(raw);
      expect(raw).toContain("대상자A");
    }
    const [doc] = await db.select().from(documents).where(eq(documents.id, documentId));
    expect(doc).toMatchObject({ status: "EXTRACTED", modelName: "deepseek-flash" });
    expect(await db.select().from(visitLogs).where(eq(visitLogs.documentId, documentId))).toHaveLength(1);
  });

  it("일일 보고서: 보낸 본문에 등록 이름이 없고 보고서가 만들어진다", async () => {
    const recipientId = await newRecipient();
    const date = "2026-12-09";
    await db.insert(visitLogs).values({
      recipientId,
      careWorkerId,
      schemaVersion: "0.2-draft",
      status: "CONFIRMED",
      source: "PDF",
      visitDate: date,
      startTime: "10:00",
      endTime: "10:30",
      serviceType: "VISIT",
      health: "GOOD",
      mealStatus: "CONFIRMED",
      mealCount: 2,
      medication: "TAKEN",
      emotion: "STABLE",
      specialNote: "NONE",
      memo: "가상대상자01 님과 가상지원사A가 함께 산책했습니다.",
      confirmedAt: new Date(),
    });
    const { llm, rawBodies } = deepseek();
    const handler = createDailyReportHandler({ db, llm, generateRetryCount: loadConfig().report.generate_retry_count, logger });
    const message = createEnvelope({
      type: "REPORT_GENERATE",
      idempotencyKey: idempotencyKey.reportGenerateDaily(recipientId, date, 1),
      traceId: "trace-ds-report",
      payload: { reportType: "DAILY", recipientId, date, revision: 1 },
    });
    const outcome = await processQueueMessage(
      { db, sqs: { delete: async () => undefined }, queue: "REPORT", handler, logger },
      { sqsMessageId: randomUUID(), receiptHandle: "h", body: JSON.stringify(message), receiveCount: 1 },
    );

    expect(outcome).toBe("PROCESSED");
    // 원본용 한 번, 보호자용 한 번. 보호자용 자료에는 가명도 넣지 않습니다.
    expect(rawBodies()).toHaveLength(2);
    rawBodies().forEach((raw) => expectNoNames(raw));
    expect(rawBodies()[0]).toContain("대상자A");
    expect((JSON.parse(rawBodies()[1]!) as { messages: { content: string }[] }).messages[0]!.content).toBe(GUARDIAN_REPORT_SYSTEM_PROMPT);
    const [report] = await db.select().from(reports).where(eq(reports.recipientId, recipientId));
    expect(report).toMatchObject({ status: "PENDING_REVIEW", modelName: "deepseek-flash" });
    expect(report?.aiStatus).not.toBe("FAILED");
    const content = report!.content as { summaryLine: { text: string } };
    // 돌아온 가명(대상자A)은 저장 전에 등록 이름으로 되돌립니다.
    expect(content.summaryLine.text).toContain("가상대상자01");
  });
});
