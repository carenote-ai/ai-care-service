import { IncidentReportContent, idempotencyKey } from "@ai-care/contracts";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/load.js";
import { migrateUp } from "../db/migrate.js";
import { incidentActions, incidents, notifications, recipientAssignments, recipients, reportRevisions, reports, users } from "../db/schema/index.js";
import { createTempDatabase, TEST_DB_URL, type TempDatabase } from "../db/test-db.js";
import { createFailingLlm, createMockLlm, type LlmClient, type LlmRequest } from "../documents/llm.js";
import { createLogger } from "../logger.js";
import { processQueueMessage } from "../queue/consumer.js";
import { createEnvelope } from "../queue/envelope.js";
import { createRecipient, createUser, testDb, type TestDb } from "../queue/test-fixtures.js";
import { createReportGenerateHandler } from "./generate-handler.js";
import { refreshIncidentReportResult } from "./incident-result.js";
import { mockIncidentReportResponder } from "./incident-prompt.js";
import { toAgencyIncidentCopy } from "./delivery-copy.js";
import { renderAgencyReportHtml } from "./delivery-render.js";

// 이슈 #159 완료 조건: 끝난 사건마다 1건이 `PENDING_REVIEW`, 시각 일치, 상세 주소 없음, 테스트 표시, 오탐·누움 확인 요청은 없음. 시험마다 임시 DB를 만듭니다.

const DETECTED = new Date("2026-12-09T01:00:00Z");
const ACTED = new Date("2026-12-09T01:02:30Z");
const logger = createLogger({ service: "test", write: () => undefined });

describe.skipIf(!TEST_DB_URL)("REPORT_GENERATE 사건 보고서 (#159)", () => {
  let tmp: TempDatabase;
  let db: TestDb;
  let careWorkerId: string;
  let socialWorkerId: string;
  let agencyId: string;

  beforeAll(async () => {
    tmp = await createTempDatabase(TEST_DB_URL as string);
    await migrateUp(tmp.pool);
    db = testDb(tmp.pool);
    const { agency, user } = await createUser(db);
    await db.update(users).set({ name: "가상지원사A" }).where(eq(users.id, user.id));
    careWorkerId = user.id;
    agencyId = agency.id;
    const social = await createUser(db);
    await db.update(users).set({ role: "SOCIAL_WORKER", status: "ACTIVE", agencyId }).where(eq(users.id, social.user.id));
    socialWorkerId = social.user.id;
  });
  afterAll(async () => {
    await tmp?.drop();
  });

  async function newIncident(fields: Partial<typeof incidents.$inferInsert> = {}) {
    const recipient = await createRecipient(db, agencyId);
    await db
      .update(recipients)
      .set({ name: "가상대상자01", recipientCode: `TEST-I-${randomUUID().slice(0, 6)}`, livingNotes: "가상대상자01 님은 혼자 지냅니다. 연락 010-1234-5678" })
      .where(eq(recipients.id, recipient.id));
    await db.insert(recipientAssignments).values({ recipientId: recipient.id, userId: socialWorkerId });
    const [incident] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-${randomUUID().slice(0, 12)}`,
        recipientId: recipient.id,
        type: "FALL",
        status: "RESOLVED",
        escalationMode: "CHAIN",
        isTest: false,
        traceId: "trace-incident",
        sourceEventId: randomUUID(),
        detectedAt: DETECTED,
        receivedAt: DETECTED,
        score: 82,
        features: { hipDropSpeed: 1.8, torsoAngleChangeDeg: 78, torsoAngleChangeSec: 0.8, boxRatioFlipped: true, stillSec: 31 },
        verification: "OK",
        closedAt: ACTED,
        closedBy: careWorkerId,
        closeMethod: "VISIT",
        ...fields,
      })
      .returning();
    await db.insert(incidentActions).values({ incidentId: incident!.id, userId: careWorkerId, actionType: "ON_SITE", closeMethod: "VISIT", memo: "가상대상자01 님 확인, 010-9999-8888", clientRequestId: randomUUID(), actedAt: ACTED });
    return incident!;
  }

  async function run(incidentId: string, llm: LlmClient | null) {
    const config = loadConfig();
    const handler = createReportGenerateHandler({ db, llm, generateRetryCount: config.report.generate_retry_count, fall: config.fall, logger });
    const message = createEnvelope({
      type: "REPORT_GENERATE",
      idempotencyKey: `${idempotencyKey.reportGenerateIncident(incidentId, 1)}:${randomUUID()}`,
      traceId: "trace-report",
      incidentId,
      payload: { reportType: "INCIDENT", incidentId, revision: 1 },
    });
    await processQueueMessage({ db, sqs: { delete: async () => undefined }, queue: "REPORT", handler, logger }, { sqsMessageId: randomUUID(), receiptHandle: "h", body: JSON.stringify(message), receiveCount: 1 });
    return db.select().from(reports).where(eq(reports.incidentId, incidentId));
  }

  const mock = (seen: LlmRequest[] = []) => createMockLlm({ INCIDENT_REPORT: (request) => (seen.push(request), mockIncidentReportResponder(request)) });

  it("끝난 낙상 사건은 보고서 1건이 PENDING_REVIEW가 되고 배정 사회복지사에게 알린다", async () => {
    const incident = await newIncident();
    const seen: LlmRequest[] = [];
    await run(incident.id, mock(seen));
    const rows = await run(incident.id, mock(seen));

    expect(rows).toHaveLength(1);
    const report = rows[0]!;
    expect(report).toMatchObject({ type: "INCIDENT", status: "PENDING_REVIEW", aiStatus: "OK", isTest: true, hasAnomaly: false, reportDate: null });
    const content = IncidentReportContent.parse(report.content);
    expect(content.accident.accidentTypes).toEqual(["위기 예방(대응) 사례", "기타(낙상 의심)"]);
    expect(content.accident.foundBy).toBe("시스템 자동 감지");
    expect(content.accident.occurredAt).toBe("2026-12-09T10:00:00+09:00");
    expect(content.accident.foundAt).toBe(content.accident.occurredAt);
    expect(content.accident.actions).toEqual([{ at: "2026-12-09T10:02:30+09:00", text: expect.stringContaining("현장 대응 · 방문") }]);
    expect(content.accident.timeline).toContainEqual({ at: "2026-12-09T10:02:30+09:00", text: "담당자 조치 · 현장 대응" });
    expect(content.result).toMatchObject({ outcome: "분류 전", testMark: "테스트 사건" });
    // LLM에는 실명·전화번호가 가지 않고, 본문의 사람이 쓴 글에서도 전화번호를 뺍니다.
    expect(seen.map((request) => request.user).join("")).not.toMatch(/가상대상자01|가상지원사A|010-/);
    expect(JSON.stringify(content)).not.toMatch(/010-|addressDetail/);
    expect(await db.select().from(reportRevisions).where(eq(reportRevisions.reportId, report.id))).toHaveLength(1);
    expect(await db.select({ userId: notifications.userId }).from(notifications).where(eq(notifications.reportId, report.id))).toEqual([{ userId: socialWorkerId }]);
    // 기관용 PDF에 영어 칸 이름이 남지 않습니다.
    const html = renderAgencyReportHtml({ title: "낙상 사건 보고서", isTest: true, copy: toAgencyIncidentCopy(content) });
    expect(html.match(/<th>[a-zA-Z]+<\/th>/g)).toBeNull();
  });

  it.each([
    ["오탐", { status: "DISMISSED" as const }],
    ["누움 확인 요청", { type: "LYING_LONG" as const }],
    ["새 사건으로 이어짐", { closeMethod: "NEW_INCIDENT" as const }],
  ])("%s 사건은 보고서를 만들지 않는다", async (_label, fields) => {
    const incident = await newIncident(fields);
    expect(await run(incident.id, mock())).toHaveLength(0);
  });

  it("LLM이 실패해도 코드가 채운 부분으로 PENDING_REVIEW가 된다", async () => {
    const incident = await newIncident();
    const [report] = await run(incident.id, createFailingLlm());

    expect(report).toMatchObject({ status: "PENDING_REVIEW", aiStatus: "FAILED", hasAnomaly: true });
    const content = IncidentReportContent.parse(report!.content);
    expect(content.accident.plan).toBeNull();
    expect(content.summary).toMatchObject({ what: "낙상 의심 감지" });
  });

  it("검토 대기 중에 결과를 분류하면 결과 확인이 바뀌고, 승인된 보고서는 그대로다", async () => {
    const incident = await newIncident();
    const [report] = await run(incident.id, mock());
    await db.update(incidents).set({ outcome: "REAL_FALL" }).where(eq(incidents.id, incident.id));
    await db.transaction((tx) => refreshIncidentReportResult(tx, incident.id));
    const read = async () => IncidentReportContent.parse((await db.select().from(reports).where(eq(reports.id, report!.id)))[0]!.content).result;
    // 사건은 실제 사건이어도 대상자 코드가 TEST-면 테스트 표시가 남는다.
    expect(await read()).toMatchObject({ outcome: "실제 낙상", testMark: "테스트 사건" });

    await db.update(reports).set({ status: "APPROVED" }).where(eq(reports.id, report!.id));
    await db.update(incidents).set({ outcome: "OTHER" }).where(eq(incidents.id, incident.id));
    await db.transaction((tx) => refreshIncidentReportResult(tx, incident.id));
    expect(await read()).toMatchObject({ outcome: "실제 낙상" });
  });
});
