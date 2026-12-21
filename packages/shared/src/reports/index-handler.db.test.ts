import { DailyReportContent, IncidentReportContent, idempotencyKey } from "@ai-care/contracts";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../config/load.js";
import { migrateUp } from "../db/migrate.js";
import { guardians, outboxMessages, recipientAssignments, recipients, reportChunks, reportDeliveries, reports, users } from "../db/schema/index.js";
import { createTempDatabase, TEST_DB_URL, type TempDatabase } from "../db/test-db.js";
import { pseudonymToken } from "../documents/pseudonymize.js";
import { createLogger } from "../logger.js";
import { processQueueMessage } from "../queue/consumer.js";
import { createEnvelope } from "../queue/envelope.js";
import { createOutbox } from "../queue/outbox.js";
import { createRecipient, createUser, testDb, type TestDb } from "../queue/test-fixtures.js";
import { createReportDeliverHandler } from "./delivery-handler.js";
import { createMockEmbedder } from "./embedding.js";
import { cleanupOldModelChunks, createReportIndexHandler, reindexReports } from "./index-handler.js";

// 이슈 #165 완료 조건: 승인한 원본과 전달에 성공한 보호자용 전달본만, 실명·식별 정보 없이, 판마다 하나만.

const logger = createLogger({ service: "test", write: () => undefined });
const config = loadConfig();
const KEY = "test-pseudonym-key";
const NAMES = { recipient: "김가상", staff: "박담당", guardian: "이보호" };
const SECRETS = ["010-1234-5678", "900101-1234567", "서울특별시 종로구 세종로 12"];

const daily = (summary: string) =>
  DailyReportContent.parse({
    header: { who: NAMES.recipient, when: "2026-12-09", where: ["거실"], what: "일일 케어 리포트", how: "카메라 감지", why: "안전 확인" },
    summaryLine: { text: summary, source: "AI" },
    overallStatus: { activity: "NORMAL", health: "GOOD", meal: "CONFIRMED", mealCount: 2, medication: "TAKEN", emotion: "STABLE" },
    activity: { postureMinutes: { standing: 1, sitting: 1, lying: 1, absent: 1 }, byCamera: [], hourly: [], baseline: null },
    visitLogs: [
      {
        visitLogId: randomUUID(),
        serviceName: "안전지원",
        startTime: "10:00",
        endTime: "11:00",
        durationMin: 60,
        workSummary: { text: `${NAMES.staff}이 ${NAMES.recipient} 어르신과 통화. 연락처 ${SECRETS[0]}, 주민번호 ${SECRETS[1]}, ${SECRETS[2]}`, source: "INPUT" },
      },
    ],
    anomalies: [],
    incidents: [],
    recommendations: [],
    guardian: { summaryLine: `${NAMES.recipient} 어르신은 잘 지내셨습니다. ${NAMES.guardian} 님께`, recommendations: [] },
  });

describe.skipIf(!TEST_DB_URL)("REPORT_INDEX 보고서 색인 (#165)", () => {
  let tmp: TempDatabase;
  let db: TestDb;
  let agencyId: string;
  const sentTexts: string[] = [];
  const mock = createMockEmbedder("model-a");
  const embedder = {
    model: mock.model,
    embed: async (texts: readonly string[]) => {
      sentTexts.push(...texts);
      return mock.embed(texts);
    },
  };

  beforeAll(async () => {
    tmp = await createTempDatabase(TEST_DB_URL as string);
    await migrateUp(tmp.pool);
    db = testDb(tmp.pool);
    agencyId = (await createUser(db)).agency.id;
  }, 30_000);
  afterAll(async () => {
    await tmp?.drop();
  });
  beforeEach(async () => {
    sentTexts.length = 0;
    await db.delete(reportChunks);
  });

  async function person(name: string, role: "SOCIAL_WORKER" | "GUARDIAN") {
    const { user } = await createUser(db);
    await db.update(users).set({ name, role, status: "ACTIVE", agencyId: role === "GUARDIAN" ? null : agencyId }).where(eq(users.id, user.id));
    return user.id;
  }

  async function fixture(status: "APPROVED" | "PENDING_REVIEW" | "REJECTED" = "APPROVED", content: object = daily("평소와 같음"), type: "DAILY" | "INCIDENT" = "DAILY") {
    const recipient = await createRecipient(db, agencyId);
    await db.update(recipients).set({ name: NAMES.recipient }).where(eq(recipients.id, recipient.id));
    const staffId = await person(NAMES.staff, "SOCIAL_WORKER");
    const guardianId = await person(NAMES.guardian, "GUARDIAN");
    await db.insert(recipientAssignments).values({ recipientId: recipient.id, userId: staffId, alertPriority: 1 });
    await db.insert(guardians).values({ recipientId: recipient.id, userId: guardianId, relationship: "자녀", linkedAt: new Date() });
    const [report] = await db
      .insert(reports)
      .values({ type, recipientId: recipient.id, reportDate: "2026-12-09", status, content: content as never, isTest: false, approvedAt: new Date(), reviewedBy: staffId })
      .returning();
    return { report: report!, recipientId: recipient.id, staffId, guardianId };
  }

  const handler = () => createReportIndexHandler({ db, embedder, pseudonymKey: KEY, chunk: config.chat, logger });

  async function index(reportId: string, options: { revision?: number; guardianUserId?: string } = {}) {
    const revision = options.revision ?? 1;
    const audience = options.guardianUserId ? ("GUARDIAN" as const) : ("INTERNAL" as const);
    const guardianUserId = options.guardianUserId ?? null;
    const message = createEnvelope({
      type: "REPORT_INDEX",
      idempotencyKey: idempotencyKey.reportIndex(reportId, revision, audience, guardianUserId),
      traceId: "trace-165",
      payload: { reportId, revision, audience, guardianUserId },
    });
    const committed = await handler().execute(message);
    await db.transaction((tx) => handler().commit(tx, message, committed));
    return message;
  }

  const chunksOf = (reportId: string) => db.select().from(reportChunks).where(eq(reportChunks.reportId, reportId)).orderBy(reportChunks.section, reportChunks.seq);

  it("승인한 원본은 구성 항목별 조각이 되고 모델 이름과 차원이 저장된다", async () => {
    const { report, recipientId } = await fixture();
    await index(report.id);
    const chunks = await chunksOf(report.id);
    expect(chunks.map((chunk) => chunk.section)).toEqual([0, 1, 2, 3, 4, 8]);
    for (const chunk of chunks) {
      expect(chunk).toMatchObject({ audience: "INTERNAL", guardianUserId: null, recipientId, reportType: "DAILY", reportDate: "2026-12-09", revision: 1, embeddingModel: "model-a", embeddingDim: 1024 });
      expect(chunk.embedding).toHaveLength(1024);
    }
  });

  it("승인 전·반려된 판과 지난 판은 조각이 없다", async () => {
    for (const status of ["PENDING_REVIEW", "REJECTED"] as const) {
      const { report } = await fixture(status);
      await index(report.id);
      expect(await chunksOf(report.id)).toEqual([]);
    }
    const { report } = await fixture();
    await index(report.id, { revision: 2 });
    expect(await chunksOf(report.id)).toEqual([]);
    expect(sentTexts).toEqual([]);
  });

  it("임베딩 요청과 저장한 조각에 등록된 실명·전화번호·주소·주민등록번호가 없고, 고정 가명을 쓴다", async () => {
    const { report, recipientId, staffId, guardianId } = await fixture();
    await db.insert(reportDeliveries).values({ reportId: report.id, audience: "GUARDIAN", channel: "APP_PUSH", guardianUserId: guardianId, status: "DELIVERED" });
    await index(report.id);
    await index(report.id, { guardianUserId: guardianId });
    const stored = (await chunksOf(report.id)).map((chunk) => chunk.contentPseudo);
    for (const text of [...stored, ...sentTexts]) {
      for (const secret of [...Object.values(NAMES), ...SECRETS]) expect(text).not.toContain(secret);
    }
    const all = stored.join("\n");
    expect(all).toContain(pseudonymToken("대상자", recipientId, KEY));
    expect(all).toContain(pseudonymToken("담당자", staffId, KEY));
  });

  it("같은 기관 다른 대상자 이름이 메모에 있어도 임베딩 요청과 조각에 원문으로 없다(#897)", async () => {
    const other = await createRecipient(db, agencyId);
    await db.update(recipients).set({ name: "최이웃" }).where(eq(recipients.id, other.id));
    const { report } = await fixture("APPROVED", daily("최이웃 어르신 댁에도 들러 안부를 확인함"));
    await index(report.id);
    const stored = (await chunksOf(report.id)).map((chunk) => chunk.contentPseudo);
    expect(stored.length).toBeGreaterThan(0);
    for (const text of [...stored, ...sentTexts]) expect(text).not.toContain("최이웃");
    expect(stored.join("\n")).toContain(pseudonymToken("대상자", other.id, KEY));
  });

  it("보호자용 전달본은 전달에 성공한 뒤에만 조각이 생기고 전달받은 보호자를 기록한다", async () => {
    const { report, guardianId } = await fixture();
    await db.insert(reportDeliveries).values({ reportId: report.id, audience: "GUARDIAN", channel: "APP_PUSH", guardianUserId: guardianId, status: "PENDING" });
    await index(report.id, { guardianUserId: guardianId });
    expect(await chunksOf(report.id)).toEqual([]);
    await db.update(reportDeliveries).set({ status: "DELIVERED" }).where(eq(reportDeliveries.reportId, report.id));
    await index(report.id, { guardianUserId: guardianId });
    const chunks = await chunksOf(report.id);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((chunk) => chunk.audience === "GUARDIAN" && chunk.guardianUserId === guardianId)).toBe(true);
    // 보호자용에는 담당자용 안부확인 업무내용이 없습니다.
    expect(chunks.map((chunk) => chunk.contentPseudo).join("\n")).not.toContain("통화");
  });

  it("사건 보고서는 구성 0~7로 색인하고 날짜는 보고서 날짜다", async () => {
    const content = IncidentReportContent.parse({
      summary: { who: NAMES.recipient },
      agency: { name: "시범 기관" },
      recipient: { name: NAMES.recipient, birthDate: "1940-01-01" },
      environment: {},
      accident: { accidentTypes: ["낙상"], place: "거실", occurredAt: "2026-12-09T10:00:00+09:00", cause: null, foundAt: "2026-12-09T10:01:00+09:00", foundBy: "카메라", timeline: [], actions: [], plan: null, hospital: null, guardianContactResult: null },
      evidence: {},
      judgement: {},
      result: { outcome: "REAL_FALL" },
      guardian: {},
    });
    const { report } = await fixture("APPROVED", content, "INCIDENT");
    await index(report.id);
    const chunks = await chunksOf(report.id);
    expect(chunks.map((chunk) => chunk.section)).toEqual([0, 1, 2, 4, 7]);
    expect(chunks.map((chunk) => chunk.contentPseudo).join("\n")).not.toContain("1940-01-01");
  });

  it("새 판을 색인하면 이전 판 조각이 남지 않고, 같은 작업이 두 번 와도 조각 수가 같다", async () => {
    const { report } = await fixture();
    await index(report.id);
    const first = await chunksOf(report.id);
    await index(report.id);
    expect(await chunksOf(report.id)).toHaveLength(first.length);
    await db.update(reports).set({ revision: 2, content: daily("새 판") }).where(eq(reports.id, report.id));
    await index(report.id, { revision: 2 });
    const second = await chunksOf(report.id);
    expect(second.every((chunk) => chunk.revision === 2)).toBe(true);
    expect(second).toHaveLength(first.length);
    // 늦게 온 이전 판 작업은 새 판을 덮지 않습니다.
    await index(report.id);
    expect((await chunksOf(report.id)).every((chunk) => chunk.revision === 2)).toBe(true);
  });

  it("소비자로 처리하면 같은 키의 두 번째 메시지는 처리하지 않는다", async () => {
    const { report } = await fixture();
    const message = createEnvelope({
      type: "REPORT_INDEX",
      idempotencyKey: idempotencyKey.reportIndex(report.id, 1, "INTERNAL", null),
      traceId: "trace-165",
      payload: { reportId: report.id, revision: 1, audience: "INTERNAL", guardianUserId: null },
    });
    const run = () =>
      processQueueMessage(
        { db, sqs: { delete: async () => undefined }, queue: "REPORT", handler: handler(), logger },
        { sqsMessageId: randomUUID(), receiptHandle: "r", body: JSON.stringify(message), receiveCount: 1 },
      );
    expect(await run()).toBe("PROCESSED");
    const count = (await chunksOf(report.id)).length;
    expect(await run()).toBe("DUPLICATE");
    expect(await chunksOf(report.id)).toHaveLength(count);
  });

  it("보호자 전달에 성공하면 같은 트랜잭션에 색인 작업이 아웃박스에 들어간다", async () => {
    const { report, guardianId } = await fixture();
    const outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger });
    const deliver = createReportDeliverHandler({
      db,
      outbox,
      storage: { put: async () => undefined, get: async () => new Uint8Array() },
      mailer: { send: async () => undefined },
      pdf: { render: async () => new Uint8Array() },
      maxAttempts: 1,
      mailQuota: { dailyLimit: 1000, incidentReserve: 0 },
      sendOpsAlert: async () => ({ status: "DUPLICATE" as const }),
      logger,
    });
    await deliver.execute(createEnvelope({ type: "REPORT_DELIVER", idempotencyKey: idempotencyKey.reportDeliver(report.id, 1), traceId: "t", payload: { reportId: report.id } }), { receiveCount: 1 });
    const keys = (await db.select().from(outboxMessages)).map((row) => (row.envelope as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toContain(idempotencyKey.reportIndex(report.id, 1, "GUARDIAN", guardianId));
  });

  it("재색인은 새 모델 조각을 옆에 넣고, 정리는 새 조각이 있는 대상의 이전 모델 조각만 지운다", async () => {
    const { report } = await fixture();
    await index(report.id);
    const before = (await chunksOf(report.id)).length;
    const next = createMockEmbedder("model-b");
    const result = await reindexReports({ db, embedder: next, pseudonymKey: KEY, chunk: config.chat, logger });
    expect(result.failed).toEqual([]);
    expect(await chunksOf(report.id)).toHaveLength(before * 2);
    await cleanupOldModelChunks(db, "model-b");
    expect((await chunksOf(report.id)).map((chunk) => chunk.embeddingModel)).toEqual(Array(before).fill("model-b"));
  });
});
