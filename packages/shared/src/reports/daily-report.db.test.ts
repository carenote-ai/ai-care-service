import { idempotencyKey } from "@ai-care/contracts";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateUp } from "../db/migrate.js";
import { activityBatches, deviceHeartbeats, devices, emergencyCalls, serverAliveMarks, guardians, incidentActions, incidents, notifications, recipientAssignments, recipients, reportRevisions, reports, users, visitLogs } from "../db/schema/index.js";
import { createTempDatabase, TEST_DB_URL, type TempDatabase } from "../db/test-db.js";
import { createFailingLlm, createMockLlm, createOpenAiLlm, LITELLM_MODEL_HEADER, type LlmClient, type LlmRequest } from "../documents/llm.js";
import { createLogger } from "../logger.js";
import { processQueueMessage } from "../queue/consumer.js";
import { createEnvelope } from "../queue/envelope.js";
import { loadConfig } from "../config/load.js";
import { createOutbox } from "../queue/outbox.js";
import { createRecipient, createUser, testDb, type TestDb } from "../queue/test-fixtures.js";
import { createDailyReportHandler } from "./daily-handler.js";
import { enqueueDailyReport } from "./enqueue.js";
import { mockDailyReportResponder } from "./mock-daily.js";
import { createVisitLogChangedHook } from "./visit-log-changed.js";
import { DAILY_REPORT_PROMPT_VERSION, GUARDIAN_FALLBACK_TEXT, GUARDIAN_REPORT_SYSTEM_PROMPT } from "./prompt.js";

// 이슈 #116 중간발표 완료 조건: 같은 날짜 두 번 → 보고서 1건, `DRAFT` 제외, `NO_RECORD`, LLM 실패 경로, LLM 요청에 등록 이름 없음. 시험마다 임시 DB를 만듭니다.

const DATE = "2026-12-09";
const logger = createLogger({ service: "test", write: () => undefined });

describe.skipIf(!TEST_DB_URL)("REPORT_GENERATE 일일 리포트 (#116)", () => {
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

  /** 시험마다 새 대상자를 씁니다. */
  async function newRecipient(code = "TEST-S01") {
    const recipient = await createRecipient(db, agencyId);
    await db.update(recipients).set({ name: "가상대상자01", recipientCode: `${code}-${randomUUID().slice(0, 6)}` }).where(eq(recipients.id, recipient.id));
    return recipient.id;
  }

  async function addLog(recipientId: string, fields: Partial<typeof visitLogs.$inferInsert> = {}) {
    const [row] = await db
      .insert(visitLogs)
      .values({
        recipientId,
        careWorkerId,
        schemaVersion: "0.2-draft",
        status: "CONFIRMED",
        source: "PDF",
        visitDate: DATE,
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
        ...fields,
      })
      .returning();
    return row!;
  }

  async function run(recipientId: string, llm: LlmClient | null, date = DATE, uptime?: { lowUptimePct: number; serverDownGapSec: number }, baseline?: { days: number; ratio: number }) {
    const handler = createDailyReportHandler({ db, llm, generateRetryCount: loadConfig().report.generate_retry_count, uptime, baseline, logger });
    const message = createEnvelope({
      type: "REPORT_GENERATE",
      idempotencyKey: idempotencyKey.reportGenerateDaily(recipientId, date, 1),
      traceId: "trace-report",
      payload: { reportType: "DAILY", recipientId, date, revision: 1 },
    });
    return processQueueMessage({ db, sqs: { delete: async () => undefined }, queue: "REPORT", handler, logger }, { sqsMessageId: randomUUID(), receiptHandle: "h", body: JSON.stringify(message), receiveCount: 1 });
  }

  const mock = (seen: LlmRequest[] = []) => createMockLlm({ DAILY_REPORT: (request) => (seen.push(request), mockDailyReportResponder(request)) });
  const reportsOf = (recipientId: string) => db.select().from(reports).where(eq(reports.recipientId, recipientId));

  it("확정 기록이 있으면 PENDING_REVIEW 보고서가 1건 생기고, 같은 메시지를 다시 처리해도 2건이 되지 않는다", async () => {
    const recipientId = await newRecipient();
    const log = await addLog(recipientId);
    expect(await run(recipientId, mock())).toBe("PROCESSED");
    expect(await run(recipientId, mock())).toBe("DUPLICATE");
    // 다른 판 번호·다른 키로 다시 들어와도 같은 날짜는 만들지 않는다.
    const handler = createDailyReportHandler({ db, llm: mock(), generateRetryCount: loadConfig().report.generate_retry_count, logger });
    const again = createEnvelope({
      type: "REPORT_GENERATE",
      idempotencyKey: idempotencyKey.reportGenerateDaily(recipientId, DATE, 2),
      traceId: "trace-report-2",
      payload: { reportType: "DAILY", recipientId, date: DATE, revision: 2 },
    });
    await processQueueMessage({ db, sqs: { delete: async () => undefined }, queue: "REPORT", handler, logger }, { sqsMessageId: randomUUID(), receiptHandle: "h", body: JSON.stringify(again), receiveCount: 1 });

    const rows = await reportsOf(recipientId);
    expect(rows).toHaveLength(1);
    const report = rows[0]!;
    expect(report).toMatchObject({ type: "DAILY", reportDate: DATE, status: "PENDING_REVIEW", revision: 1, aiStatus: "OK", modelName: "mock", hasAnomaly: false, isTest: true });
    expect(report.promptVersion).toBe(DAILY_REPORT_PROMPT_VERSION);
    expect(report.generationMs).toBeGreaterThanOrEqual(0);
    expect((report.content as { guardian: { summaryLine: string } }).guardian.summaryLine).toContain("안부확인 1회");
    const content = report.content as { summaryLine: { source: string }; visitLogs: Array<{ visitLogId: string; serviceName: string; durationMin: number; workSummary: { source: string } }>; overallStatus: Record<string, unknown> };
    expect(content.summaryLine.source).toBe("AI");
    expect(content.visitLogs).toMatchObject([{ visitLogId: log.id, serviceName: "안전지원-안부확인-방문 안부확인", durationMin: 30, workSummary: { source: "AI" } }]);
    expect(content.overallStatus).toMatchObject({ activity: "NO_RECORD", health: "GOOD", meal: "CONFIRMED", mealCount: 2, medication: "TAKEN", emotion: "STABLE" });
    const revisions = await db.select().from(reportRevisions).where(eq(reportRevisions.reportId, report.id));
    expect(revisions).toMatchObject([{ revision: 1, reason: "GENERATED", createdBy: null }]);
  });

  it("명령으로 두 번 넣어도 보고서는 1건이다(같은 키의 메시지 두 통)", async () => {
    const recipientId = await newRecipient();
    await addLog(recipientId);
    const sent: Array<{ queue: string; body: string }> = [];
    const outbox = createOutbox({ db, sqs: { send: async (queue, body) => void sent.push({ queue, body }) }, config: loadConfig().outbox, logger });
    const first = await enqueueDailyReport(outbox, { recipientId, date: DATE, traceId: "t1" });
    const second = await enqueueDailyReport(outbox, { recipientId, date: DATE, traceId: "t2" });
    expect(first.idempotencyKey).toBe(`REPORT_GENERATE:DAILY:${recipientId}:${DATE}:1`);
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(sent.map((entry) => entry.queue)).toEqual(["REPORT", "REPORT"]);
    for (const { body } of sent) {
      const handler = createDailyReportHandler({ db, llm: mock(), generateRetryCount: loadConfig().report.generate_retry_count, logger });
      await processQueueMessage({ db, sqs: { delete: async () => undefined }, queue: "REPORT", handler, logger }, { sqsMessageId: randomUUID(), receiptHandle: "h", body, receiveCount: 1 });
    }
    expect(await reportsOf(recipientId)).toHaveLength(1);
  });

  it("확인 전(DRAFT) 기록과 다른 날짜의 기록은 들어가지 않는다", async () => {
    const recipientId = await newRecipient();
    const confirmed = await addLog(recipientId);
    await addLog(recipientId, { status: "DRAFT", health: "ABNORMAL", memo: "초안" });
    await addLog(recipientId, { visitDate: "2026-12-08", health: "ABNORMAL" });
    await run(recipientId, mock());
    const [report] = await reportsOf(recipientId);
    const content = report!.content as { visitLogs: Array<{ visitLogId: string }>; overallStatus: { health: string } };
    expect(content.visitLogs.map((entry) => entry.visitLogId)).toEqual([confirmed.id]);
    expect(content.overallStatus.health).toBe("GOOD");
    expect(report!.hasAnomaly).toBe(false);
  });

  it("안부확인이 없고 사건만 있으면 건강·식사·복약·정서가 NO_RECORD다", async () => {
    const recipientId = await newRecipient();
    const [incident] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261209-${randomUUID().slice(0, 8)}`,
        recipientId,
        type: "FALL",
        status: "RESOLVED",
        escalationMode: "CHAIN",
        isTest: true,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: new Date(`${DATE}T15:00:00+09:00`),
        receivedAt: new Date(`${DATE}T15:00:01+09:00`),
        outcome: "REAL_FALL",
      })
      .returning();
    await run(recipientId, mock());
    const [report] = await reportsOf(recipientId);
    const content = report!.content as { overallStatus: Record<string, unknown>; visitLogs: unknown[]; incidents: Array<{ incidentId: string; displayNo: string }> };
    expect(content.overallStatus).toMatchObject({ activity: "NO_RECORD", health: "NO_RECORD", meal: "NO_RECORD", medication: "NO_RECORD", emotion: "NO_RECORD", mealCount: null });
    expect(content.visitLogs).toEqual([]);
    expect(content.incidents).toMatchObject([{ incidentId: incident!.id, displayNo: incident!.displayNo, detectedAt: `${DATE}T15:00:00+09:00`, status: "RESOLVED", handling: "RECOVERED" }]);
    expect(report!.hasAnomaly).toBe(true);
    expect(report!.anomalyReasons).toMatchObject([{ code: "INCIDENT_TODAY", text: "15:00 낙상 의심 · 조치 완료 · 회복 확인" }]);
  });

  it("사건마다 처리를 119 접수 사유 → 마지막 담당자 조치 순으로 고르고, 한 줄씩 적는다", async () => {
    const recipientId = await newRecipient();
    const addIncident = async (time: string, status: typeof incidents.$inferInsert.status) => {
      const [row] = await db
        .insert(incidents)
        .values({
          displayNo: `FALL-20261209-${randomUUID().slice(0, 8)}`,
          recipientId,
          type: "FALL",
          status,
          escalationMode: "CHAIN",
          isTest: true,
          traceId: randomUUID(),
          sourceEventId: randomUUID(),
          detectedAt: new Date(`${DATE}T${time}+09:00`),
          receivedAt: new Date(`${DATE}T${time}+09:00`),
        })
        .returning();
      return row!;
    };
    const called = await addIncident("14:57:00", "ESCALATED_119");
    await db.insert(emergencyCalls).values({ incidentId: called.id, trigger: "NO_RESPONSE", payloadEnc: "test" });
    const onSite = await addIncident("15:30:00", "RESOLVED");
    const action = (actionType: typeof incidentActions.$inferInsert.actionType, minute: string) => ({
      incidentId: onSite.id,
      userId: careWorkerId,
      actionType,
      clientRequestId: randomUUID(),
      actedAt: new Date(`${DATE}T15:${minute}:00+09:00`),
    });
    await db.insert(incidentActions).values([action("ESCALATE_CHAIN", "31"), action("ON_SITE", "32")]);
    await addIncident("16:00:00", "NOTIFYING_1ST");
    await run(recipientId, mock());
    const [report] = await reportsOf(recipientId);
    const content = report!.content as { incidents: Array<{ status: string; handling: string }>; anomalies: Array<{ text: string }> };
    expect(content.incidents.map((entry) => [entry.status, entry.handling])).toEqual([
      ["ESCALATED_119", "CALL_119_NO_RESPONSE"],
      ["RESOLVED", "ON_SITE"],
      ["NOTIFYING_1ST", "PENDING"],
    ]);
    expect(content.anomalies.map((entry) => entry.text)).toEqual([
      "14:57 낙상 의심 · 119 신고됨 · 담당자 무응답으로 자동 신고",
      "15:30 낙상 의심 · 조치 완료 · 현장 대응",
      "16:00 낙상 의심 · 진행 중 · 조치 전",
    ]);
  });

  it("다른 날 사건은 들어가지 않고, 안부확인·사건이 모두 없으면 보고서를 만들지 않는다", async () => {
    const recipientId = await newRecipient();
    await db.insert(incidents).values({
      displayNo: `FALL-20261208-${randomUUID().slice(0, 8)}`,
      recipientId,
      type: "FALL",
      status: "RESOLVED",
      escalationMode: "CHAIN",
      isTest: true,
      traceId: randomUUID(),
      sourceEventId: randomUUID(),
      detectedAt: new Date("2026-12-08T23:59:59+09:00"),
      receivedAt: new Date("2026-12-08T23:59:59+09:00"),
    });
    await addLog(recipientId, { status: "DRAFT" });
    expect(await run(recipientId, mock())).toBe("PROCESSED");
    expect(await reportsOf(recipientId)).toHaveLength(0);
  });

  it("LLM이 계속 실패해도 PENDING_REVIEW까지 가고 AI_GENERATION_FAILED가 붙는다(코드가 채운 부분만)", async () => {
    for (const llm of [createFailingLlm(), null]) {
      const recipientId = await newRecipient();
      await addLog(recipientId, { memo: "혼자 식사하심" });
      expect(await run(recipientId, llm)).toBe("PROCESSED");
      const [report] = await reportsOf(recipientId);
      expect(report).toMatchObject({ status: "PENDING_REVIEW", aiStatus: "FAILED", hasAnomaly: true, modelName: llm ? "failing" : null });
      expect(report!.anomalyReasons).toMatchObject([{ code: "AI_GENERATION_FAILED" }]);
      const content = report!.content as { summaryLine: { source: string }; visitLogs: Array<{ workSummary: { text: string; source: string } }>; overallStatus: Record<string, unknown> };
      expect(content.summaryLine.source).toBe("AUTO");
      expect(report!.content).toMatchObject({ guardian: { summaryLine: GUARDIAN_FALLBACK_TEXT, recommendations: [] } });
      expect(content.visitLogs[0]!.workSummary).toEqual({ text: "혼자 식사하심", source: "INPUT" });
      expect(content.overallStatus).toMatchObject({ health: "GOOD", meal: "CONFIRMED" });
    }
  });

  describe("reports.model_name에는 실제로 답한 모델을 남긴다 (#412)", () => {
    /**
     * LiteLLM 별칭 `report`가 실제 모델로 바뀌어 답하는 OpenAI 형식 응답. 운영처럼 실제 모델은 헤더 `x-litellm-model-name`에,
     * 본문 `model`에는 `bodyModel`(기본: 별칭 `report`)을 싣습니다. `headerModel`이 `undefined`면 헤더가 없고, `answer`가 `null`이면 HTTP 500입니다.
     */
    const routed = (
      headerModel: string | undefined,
      answer: ((request: LlmRequest) => string) | null = mockDailyReportResponder,
      bodyModel = "report",
    ) =>
      createOpenAiLlm({
        baseUrl: "http://litellm.test/v1",
        model: "report",
        timeoutSec: 5,
        fetchImpl: (async (_url: string, init: RequestInit) => {
          if (!answer) return new Response("down", { status: 500 });
          const { messages } = JSON.parse(String(init.body)) as { messages: { content: string }[] };
          const content = answer({ task: "DAILY_REPORT", system: messages[0]!.content, user: messages[1]!.content });
          return new Response(JSON.stringify({ model: bodyModel, choices: [{ message: { content } }] }), {
            headers: headerModel === undefined ? {} : { [LITELLM_MODEL_HEADER]: headerModel },
          });
        }) as unknown as typeof fetch,
      });

    it("생성 성공: 응답 헤더 x-litellm-model-name 값을 저장한다", async () => {
      const recipientId = await newRecipient();
      await addLog(recipientId);
      await run(recipientId, routed("bedrock/apac.amazon.nova-lite-v1:0"));
      expect(await reportsOf(recipientId)).toMatchObject([{ aiStatus: "OK", modelName: "bedrock/apac.amazon.nova-lite-v1:0" }]);
    });

    it("생성 성공: 헤더가 없으면 설정값(LLM_MODEL)을 저장한다", async () => {
      const recipientId = await newRecipient();
      await addLog(recipientId);
      await run(recipientId, routed(undefined));
      expect(await reportsOf(recipientId)).toMatchObject([{ aiStatus: "OK", modelName: "report" }]);
    });

    it("생성 성공: 헤더가 비어 있으면 설정값을 저장한다", async () => {
      const recipientId = await newRecipient();
      await addLog(recipientId);
      await run(recipientId, routed(" "));
      expect(await reportsOf(recipientId)).toMatchObject([{ aiStatus: "OK", modelName: "report" }]);
    });

    it("생성 성공: 본문에 model이 있어도 헤더가 없으면 설정값을 저장한다(본문 model은 쓰지 않음)", async () => {
      const recipientId = await newRecipient();
      await addLog(recipientId);
      await run(recipientId, routed(undefined, mockDailyReportResponder, "bedrock/amazon.nova-lite-v1:0"));
      expect(await reportsOf(recipientId)).toMatchObject([{ aiStatus: "OK", modelName: "report" }]);
    });

    it("FAILED(형식 오류): 응답은 받았으므로 헤더의 모델을 저장한다", async () => {
      const recipientId = await newRecipient();
      await addLog(recipientId);
      await run(recipientId, routed("anthropic/claude-haiku", () => "형식이 아닌 글"));
      expect(await reportsOf(recipientId)).toMatchObject([{ aiStatus: "FAILED", modelName: "anthropic/claude-haiku" }]);
    });

    it("FAILED(빈 응답): 두 번 모두 내용이 비어 있어도 응답은 받았으므로 헤더의 모델을 저장한다 (#435)", async () => {
      const recipientId = await newRecipient();
      await addLog(recipientId);
      await run(recipientId, routed("anthropic/claude-haiku", () => ""));
      expect(await reportsOf(recipientId)).toMatchObject([{ aiStatus: "FAILED", modelName: "anthropic/claude-haiku" }]);
    });

    it("FAILED(빈 응답, 헤더 없음): 헤더가 없으면 설정값을 저장한다 (#435)", async () => {
      const recipientId = await newRecipient();
      await addLog(recipientId);
      await run(recipientId, routed(undefined, () => ""));
      expect(await reportsOf(recipientId)).toMatchObject([{ aiStatus: "FAILED", modelName: "report" }]);
    });

    it("FAILED(응답 없음): HTTP 오류로 응답을 못 받으면 설정값을 저장한다", async () => {
      const recipientId = await newRecipient();
      await addLog(recipientId);
      await run(recipientId, routed("bedrock/amazon.nova-lite-v1:0", null));
      expect(await reportsOf(recipientId)).toMatchObject([{ aiStatus: "FAILED", modelName: "report" }]);
    });
  });

  it("LLM이 형식에 맞지 않게 한 번 답하면 한 번 더 요청하고, 두 번 다 틀리면 실패로 끝난다", async () => {
    const recipientId = await newRecipient();
    await addLog(recipientId);
    let calls = 0;
    const flaky = createMockLlm({ DAILY_REPORT: (request) => (++calls === 1 ? "형식이 아닌 글" : mockDailyReportResponder(request)) });
    await run(recipientId, flaky);
    expect(calls).toBe(3); // 원본용 2번, 보호자용 1번
    expect(await reportsOf(recipientId)).toMatchObject([{ aiStatus: "OK" }]);

    const other = await newRecipient();
    await addLog(other);
    let badCalls = 0;
    await run(other, createMockLlm({ DAILY_REPORT: () => (++badCalls, JSON.stringify({ summaryLine: "" })) }));
    expect(badCalls).toBe(4); // 원본용 2번, 보호자용 2번
    expect(await reportsOf(other)).toMatchObject([{ aiStatus: "FAILED" }]);
  });

  it("이상 소견 표시는 확정 기록의 값으로 붙는다", async () => {
    const recipientId = await newRecipient();
    await addLog(recipientId, { health: "ABNORMAL", medication: "MISSED", mealStatus: "SKIPPED", mealCount: 0, emotion: "DEPRESSED_LONELY", specialNote: "PRESENT", memo: "특이" });
    await addLog(recipientId, { serviceType: "PHONE", callResult: "MISSED", voiceAbnormality: "SLURRED", startTime: "14:00", endTime: "14:10" });
    await run(recipientId, mock());
    const [report] = await reportsOf(recipientId);
    const codes = (report!.anomalyReasons as Array<{ code: string }>).map((entry) => entry.code).sort();
    expect(codes).toEqual(["CALL_UNANSWERED", "EMOTION_CONCERN", "HEALTH_ABNORMAL", "MEAL_SKIPPED", "MEDICATION_MISSED", "SPECIAL_NOTE", "VOICE_ABNORMAL"]);
    expect(report!.hasAnomaly).toBe(true);
    const content = report!.content as { anomalies: Array<{ code: string; refType: string; refId: string; at: string | null }>; overallStatus: Record<string, unknown> };
    expect(content.anomalies.find((entry) => entry.code === "CALL_UNANSWERED")).toMatchObject({ refType: "VISIT_LOG", at: `${DATE}T14:00:00+09:00` });
    expect(content.overallStatus).toMatchObject({ health: "ABNORMAL", meal: "SKIPPED", medication: "MISSED", emotion: "DEPRESSED_LONELY" });
    expect(codes).not.toContain("LOW_UPTIME");
  });

  // ── 가동률 이상 소견 LOW_UPTIME (#766) ───────────────────────────────────

  const UPTIME_DATE = "2026-12-10";
  const UPTIME_DAY_START = new Date(`${UPTIME_DATE}T00:00:00+09:00`);
  const minuteAt = (minute: number) => new Date(UPTIME_DAY_START.getTime() + minute * 60_000);
  const uptimeConfig = () => ({ lowUptimePct: loadConfig().report.low_uptime_pct, serverDownGapSec: loadConfig().report.server_down_gap_sec });
  const beatRow = (deviceId: string, receivedAt: Date) => ({ deviceId, receivedAt, batteryPct: 80, isCharging: true, temperatureC: 30, actualFps: 15, isCameraOk: true, isWsConnected: true, isTooDark: false });
  const lowUptimeOf = async (recipientId: string) => {
    const [report] = await reportsOf(recipientId);
    const reasons = report!.anomalyReasons as Array<{ code: string }>;
    const content = report!.content as { activity: { byCamera: Array<{ label: string; uptimePct: number }> } };
    return { codes: reasons.map((entry) => entry.code), byCamera: content.activity.byCamera };
  };

  it("가동률 79%인 카메라가 있으면 LOW_UPTIME이 붙고, 80%면 붙지 않는다 (기준은 report.low_uptime_pct)", async () => {
    const low = await newRecipient();
    await addLog(low, { visitDate: UPTIME_DATE });
    const lowCamera = await addCamera(low, "안방");
    // 1440분 가운데 1138분(79.03%)
    await db.insert(deviceHeartbeats).values(Array.from({ length: 1138 }, (_, minute) => beatRow(lowCamera, minuteAt(minute))));
    expect(await run(low, mock(), UPTIME_DATE, uptimeConfig())).toBe("PROCESSED");
    expect((await lowUptimeOf(low)).codes).toContain("LOW_UPTIME");

    const edge = await newRecipient();
    await addLog(edge, { visitDate: UPTIME_DATE });
    const edgeCamera = await addCamera(edge, "거실");
    // 1440분 가운데 1152분(정확히 80%)
    await db.insert(deviceHeartbeats).values(Array.from({ length: 1152 }, (_, minute) => beatRow(edgeCamera, minuteAt(minute))));
    expect(await run(edge, mock(), UPTIME_DATE, uptimeConfig())).toBe("PROCESSED");
    const result = await lowUptimeOf(edge);
    expect(result.byCamera).toMatchObject([{ label: "거실", uptimePct: 80 }]);
    expect(result.codes).not.toContain("LOW_UPTIME");
  });

  it("기준값을 넘기지 않으면 LOW_UPTIME을 판정하지 않는다 (코드에 기본값이 없음)", async () => {
    const recipientId = await newRecipient();
    await addLog(recipientId, { visitDate: UPTIME_DATE });
    await addCamera(recipientId, "안방"); // heartbeat 없음 = 가동률 0%
    expect(await run(recipientId, mock(), UPTIME_DATE)).toBe("PROCESSED");
    expect((await lowUptimeOf(recipientId)).codes).not.toContain("LOW_UPTIME");
  });

  it("서버가 꺼져 있던 시간은 가동률 분모에서 빠진다", async () => {
    await db.delete(serverAliveMarks);
    // 서버는 0~717분, 1080~1439분에만 2분마다 신호를 남겼습니다(718~1079분은 꺼져 있었음). 카메라도 그 시간에만 heartbeat를 보냈습니다.
    const aliveMinutes = [...Array.from({ length: 718 }, (_, minute) => minute), ...Array.from({ length: 360 }, (_, index) => 1080 + index)];
    await db.insert(serverAliveMarks).values(aliveMinutes.filter((minute) => minute % 2 === 0 || minute === 717).map((minute) => ({ processId: "api", aliveAt: minuteAt(minute) })));
    const withExclusion = await newRecipient();
    const withoutExclusion = await newRecipient();
    for (const [recipientId, label] of [[withExclusion, "제외 있음"], [withoutExclusion, "제외 없음"]] as const) {
      await addLog(recipientId, { visitDate: UPTIME_DATE });
      const camera = await addCamera(recipientId, label);
      await db.insert(deviceHeartbeats).values(aliveMinutes.map((minute) => beatRow(camera, minuteAt(minute))));
    }
    // 꺼진 시간을 빼면 1078분 모두 켜져 있던 것이라 100%, 빼지 않으면 1078/1440 = 75%(LOW_UPTIME)입니다.
    expect(await run(withExclusion, mock(), UPTIME_DATE, uptimeConfig())).toBe("PROCESSED");
    expect(await run(withoutExclusion, mock(), UPTIME_DATE)).toBe("PROCESSED");
    const excluded = await lowUptimeOf(withExclusion);
    expect(excluded.byCamera).toMatchObject([{ label: "제외 있음", uptimePct: 100 }]);
    expect(excluded.codes).not.toContain("LOW_UPTIME");
    expect((await lowUptimeOf(withoutExclusion)).byCamera).toMatchObject([{ label: "제외 없음", uptimePct: 75 }]);
    await db.delete(serverAliveMarks);
  });

  it("LLM 요청 본문에 대상자·생활지원사의 등록 이름이 없고, 돌아온 가명은 실명으로 되돌린다", async () => {
    const recipientId = await newRecipient();
    // 메모에 보호자 이름·전화번호·주소가 있어도 보내지 않습니다.
    const { user: family } = await createUser(db);
    await db.update(users).set({ name: "가상보호자01" }).where(eq(users.id, family.id));
    await db.insert(guardians).values({ recipientId, userId: family.id, relationship: "자녀", linkedAt: new Date() });
    const log = await addLog(recipientId, { memo: "가상대상자01 님과 가상지원사A가 산책함. 가상보호자01(010-0000-1234)이 테스트동에서 방문 예정" });
    const seen: LlmRequest[] = [];
    const echo = createMockLlm({
      DAILY_REPORT: (request) => {
        seen.push(request);
        return JSON.stringify({ summaryLine: "대상자A는 지원사A와 안정적으로 지냈습니다.", visitLogSummaries: [{ visitLogId: log.id, text: "지원사A가 대상자A의 안부를 확인했습니다." }], anomalyTexts: [], recommendations: [{ text: "근거 없는 권고", basis: [randomUUID()] }, { text: "대상자A의 식사를 계속 살핍니다.", basis: [log.id] }] });
      },
    });
    await run(recipientId, echo);
    expect(seen.length).toBeGreaterThan(0);
    for (const request of seen) {
      expect(`${request.system}\n${request.user}`).not.toMatch(/가상대상자01|가상지원사A|가상보호자01|010-0000-1234|테스트동/);
    }
    expect(seen[0]!.user).toContain("대상자A 님과 지원사A가 산책함. 보호자A([전화번호");
    expect(seen.some((request) => request.system === GUARDIAN_REPORT_SYSTEM_PROMPT)).toBe(true);
    const [report] = await reportsOf(recipientId);
    const content = report!.content as { summaryLine: { text: string }; visitLogs: Array<{ workSummary: { text: string } }>; recommendations: Array<{ text: string }> };
    expect(content.summaryLine.text).toBe("가상대상자01는 가상지원사A와 안정적으로 지냈습니다.");
    expect(content.visitLogs[0]!.workSummary.text).toContain("가상지원사A가 가상대상자01의 안부");
    // 근거 ID가 입력에 없는 권고만 버립니다.
    expect(content.recommendations).toEqual([{ text: "가상대상자01의 식사를 계속 살핍니다.", basis: [log.id] }]);
  });

  it("같은 기관 다른 대상자 이름이 메모에 있어도 LLM 요청에 없고, 돌아온 가명은 \"다른 분\"으로 둔다(#897)", async () => {
    const recipientId = await newRecipient();
    const other = await createRecipient(db, agencyId);
    await db.update(recipients).set({ name: "가상이웃09" }).where(eq(recipients.id, other.id));
    const log = await addLog(recipientId, { memo: "가상대상자01 님 산책 뒤 가상이웃09 님 댁에도 들름" });
    const seen: LlmRequest[] = [];
    const echo = createMockLlm({
      DAILY_REPORT: (request) => {
        seen.push(request);
        return JSON.stringify({ summaryLine: "대상자A는 안정적으로 지냈습니다.", visitLogSummaries: [{ visitLogId: log.id, text: "다른분A 님 댁에도 들렀습니다." }], anomalyTexts: [], recommendations: [] });
      },
    });
    await run(recipientId, echo);
    expect(seen.length).toBeGreaterThan(0);
    for (const request of seen) expect(`${request.system}\n${request.user}`).not.toContain("가상이웃09");
    expect(seen[0]!.user).toContain("다른분A 님 댁에도 들름");
    const [report] = await reportsOf(recipientId);
    const content = report!.content as { visitLogs: Array<{ workSummary: { text: string } }> };
    expect(content.visitLogs[0]!.workSummary.text).toBe("다른 분 님 댁에도 들렀습니다.");
  });

  it("이전 처리가 끊겨 GENERATING으로 남은 행은 이어받고, 이미 끝난 보고서는 다시 만들지 않는다", async () => {
    const recipientId = await newRecipient();
    await addLog(recipientId);
    const [stuck] = await db.insert(reports).values({ type: "DAILY", recipientId, reportDate: DATE, status: "GENERATING", isTest: true }).returning();
    await run(recipientId, mock());
    const [done] = await reportsOf(recipientId);
    expect(done).toMatchObject({ id: stuck!.id, status: "PENDING_REVIEW" });
    const before = done!.content;
    await db.update(reports).set({ status: "APPROVED" }).where(eq(reports.id, done!.id));
    await run(recipientId, mock(), DATE);
    const [after] = await reportsOf(recipientId);
    expect(after).toMatchObject({ status: "APPROVED", content: before });
  });

  // ── 활동 요약 (#380) ─────────────────────────────────────────────────────

  async function addCamera(recipientId: string, label: string) {
    const [row] = await db
      .insert(devices)
      .values({ recipientId, location: "BEDROOM", label, status: "ACTIVE", tokenId: randomUUID(), appVersion: "1.0.0" })
      .returning({ id: devices.id });
    return row!.id;
  }

  const bucket = (standingSec: number, sittingSec: number, lyingSec: number, absentSec: number) => ({ standingSec, sittingSec, lyingSec, absentSec, activityIndex: 0.1 });

  it("활동 요약 묶음이 있으면 자세별 시간(분)과 사람이 보인 카메라 위치가 채워지고, 같은 1분은 카메라 1대만 센다", async () => {
    const recipientId = await newRecipient();
    await addLog(recipientId);
    const bedroom = await addCamera(recipientId, "안방");
    const living = await addCamera(recipientId, "거실");
    const kitchen = await addCamera(recipientId, "부엌");
    // 안방: 그날 09시대 60분 내내 20초 서 있음·20초 앉음·20초 화면에 없음(사람이 보인 40초).
    await db.insert(activityBatches).values({ deviceId: bedroom, recipientId, hourStart: new Date(`${DATE}T09:00:00+09:00`), buckets: Array.from({ length: 60 }, () => bucket(20, 20, 0, 20)) });
    // 거실: 같은 09시대를 함께 봄. 앞 35분은 사람이 더 오래 보여(60초 누움) 거실을, 뒤 25분은 덜 보여(10초) 안방을 셉니다.
    // 보인 시간·분이 같으면 기기 번호 순서로 정해져 시험마다 달라지므로, 같은 값이 되지 않게 둡니다.
    await db.insert(activityBatches).values({
      deviceId: living,
      recipientId,
      hourStart: new Date(`${DATE}T09:00:00+09:00`),
      buckets: Array.from({ length: 60 }, (_, i) => (i < 35 ? bucket(0, 0, 60, 0) : bucket(0, 10, 0, 50))),
    });
    // 부엌: 사람이 한 번도 보이지 않음 → "어디서"에 넣지 않습니다.
    await db.insert(activityBatches).values({ deviceId: kitchen, recipientId, hourStart: new Date(`${DATE}T10:00:00+09:00`), buckets: Array.from({ length: 60 }, () => bucket(0, 0, 0, 60)) });
    // 전날 23시대 묶음은 그날에 걸리지 않습니다.
    await db.insert(activityBatches).values({ deviceId: bedroom, recipientId, hourStart: new Date("2026-12-08T23:00:00+09:00"), buckets: Array.from({ length: 60 }, () => bucket(60, 0, 0, 0)) });

    expect(await run(recipientId, mock())).toBe("PROCESSED");
    const [report] = await reportsOf(recipientId);
    const content = report!.content as { header: { where: string[] }; activity: { postureMinutes: object; byCamera: unknown[]; hourly: unknown[]; baseline: unknown }; overallStatus: { activity: string } };
    // 09시대: 앞 35분 거실 누움 35분, 뒤 25분 안방 서 있음·앉음·화면에 없음 500초씩(초 합계를 마지막에 반올림해 8분). 10시대: 부엌 화면에 없음 60분.
    expect(content.activity.postureMinutes).toEqual({ standing: 8, sitting: 8, lying: 35, absent: 68 });
    expect(content.header.where).toEqual(["거실", "안방"]);
    expect(content.activity).toMatchObject({ hourly: [], baseline: null });
    // heartbeat가 없어 가동률은 0이고, 활동 시간은 1분마다 고른 카메라에만 더합니다.
    expect(content.activity.byCamera).toEqual(
      expect.arrayContaining([
        { deviceId: living, label: "거실", activeMinutes: 35, uptimePct: 0, detectableMinutes: 0 },
        { deviceId: bedroom, label: "안방", activeMinutes: 25, uptimePct: 0, detectableMinutes: 0 },
        { deviceId: kitchen, label: "부엌", activeMinutes: 0, uptimePct: 0, detectableMinutes: 0 },
      ]),
    );
    expect(content.overallStatus.activity).toBe("NO_RECORD");
  });

  it("안부확인·사건이 없어도 활동 요약만 있으면 보고서를 만들고, 묶음이 없는 날은 null·빈 목록이다", async () => {
    const onlyActivity = await newRecipient();
    const camera = await addCamera(onlyActivity, "안방");
    await db.insert(activityBatches).values({ deviceId: camera, recipientId: onlyActivity, hourStart: new Date(`${DATE}T23:00:00+09:00`), buckets: Array.from({ length: 60 }, () => bucket(0, 60, 0, 0)) });
    expect(await run(onlyActivity, mock())).toBe("PROCESSED");
    const [withActivity] = await reportsOf(onlyActivity);
    expect(withActivity!.content).toMatchObject({ header: { where: ["안방"] }, activity: { postureMinutes: { standing: 0, sitting: 60, lying: 0, absent: 0 } } });

    const noActivity = await newRecipient();
    await addLog(noActivity);
    expect(await run(noActivity, mock())).toBe("PROCESSED");
    const [withoutActivity] = await reportsOf(noActivity);
    expect(withoutActivity!.content).toMatchObject({ header: { where: [] }, activity: { postureMinutes: null, byCamera: [] } });
  });

  /** 대상자에게 배정한 사회복지사 */
  async function assignSocialWorker(recipientId: string) {
    const { user } = await createUser(db);
    await db.update(users).set({ role: "SOCIAL_WORKER", status: "ACTIVE" }).where(eq(users.id, user.id));
    await db.insert(recipientAssignments).values({ recipientId, userId: user.id });
    return user.id;
  }
  const notificationsOf = (userId: string) => db.select().from(notifications).where(eq(notifications.userId, userId));
  const outbox = () => createOutbox({ db, sqs: { send: async () => undefined }, config: loadConfig().outbox, logger });
  const change = (recipientId: string, visitLogId: string, kind: "CREATED" | "UPDATED" | "SUPERSEDED" = "UPDATED") => ({ kind, visitLogId, recipientId, visitDate: DATE, actorUserId: careWorkerId, traceId: "trace-change" });

  it("검토 대기가 되면 배정 사회복지사에게 REPORT_PENDING을 날짜마다 한 번만 보낸다", async () => {
    const first = await newRecipient();
    const second = await newRecipient();
    const socialWorkerId = await assignSocialWorker(first);
    await db.insert(recipientAssignments).values({ recipientId: second, userId: socialWorkerId });
    await addLog(first);
    await addLog(second);
    await run(first, mock());
    await run(second, mock());
    const [report] = await reportsOf(first);
    expect(await notificationsOf(socialWorkerId)).toMatchObject([{ type: "REPORT_PENDING", reportId: report!.id }]);
  });

  it("검토 대기 보고서가 있는 날의 기록이 바뀌면 입력이 바뀜만 표시하고 다시 만들지 않는다", async () => {
    const recipientId = await newRecipient();
    const socialWorkerId = await assignSocialWorker(recipientId);
    const log = await addLog(recipientId);
    await run(recipientId, mock());
    const [before] = await reportsOf(recipientId);
    await createVisitLogChangedHook({ db, outbox: outbox() })(change(recipientId, log.id));
    const [after] = await reportsOf(recipientId);
    expect(after).toMatchObject({ isInputChanged: true, status: "PENDING_REVIEW", revision: before!.revision, content: before!.content });
    expect((await notificationsOf(socialWorkerId)).filter((row) => row.type === "VISIT_LOG_CHANGED")).toEqual([]);
  });

  it("승인된 날의 기록이 바뀌면 보고서는 그대로 두고 VISIT_LOG_CHANGED를 한 번 만든다", async () => {
    const recipientId = await newRecipient();
    const socialWorkerId = await assignSocialWorker(recipientId);
    const log = await addLog(recipientId);
    await run(recipientId, mock());
    await db.update(reports).set({ status: "APPROVED" }).where(eq(reports.recipientId, recipientId));
    const hook = createVisitLogChangedHook({ db, outbox: outbox() });
    // 중복을 바꾸면 새 기록과 대체된 기록 두 건이 오지만 알림은 한 번이다.
    await hook(change(recipientId, log.id, "CREATED"));
    await hook(change(recipientId, log.id, "SUPERSEDED"));
    const [after] = await reportsOf(recipientId);
    expect(after!.isInputChanged).toBe(false);
    expect((await notificationsOf(socialWorkerId)).filter((row) => row.type === "VISIT_LOG_CHANGED")).toMatchObject([{ visitLogId: log.id }]);
  });

  it("카메라별 활동 시간·가동률·감지 가능 시간을 적는다", async () => {
    const recipientId = await newRecipient();
    await addLog(recipientId);
    const [device] = await db.insert(devices).values({ recipientId, location: "BEDROOM", label: "거실", status: "ACTIVE", tokenId: randomUUID(), appVersion: "1.0.0" }).returning();
    const dayStart = new Date(`${DATE}T00:00:00+09:00`).getTime();
    await db.insert(deviceHeartbeats).values(
      Array.from({ length: 144 }, (_, minute) => ({ deviceId: device!.id, receivedAt: new Date(dayStart + minute * 60_000), batteryPct: 80, isCharging: true, actualFps: 15, isWsConnected: true, isCameraOk: true, isTooDark: minute < 44 })),
    );
    await run(recipientId, mock());
    const [report] = await reportsOf(recipientId);
    expect((report!.content as { activity: { byCamera: unknown[] } }).activity.byCamera).toEqual([{ deviceId: device!.id, label: "거실", activeMinutes: 0, uptimePct: 10, detectableMinutes: 100 }]);
  });

  it("그날 뒤에 폐기한 카메라도 그날 heartbeat나 활동 묶음이 있으면 카메라별 행에 넣는다", async () => {
    const recipientId = await newRecipient();
    await addLog(recipientId);
    const add = async (label: string) => {
      const [row] = await db.insert(devices).values({ recipientId, location: "BEDROOM", label, status: "REVOKED", tokenId: randomUUID(), appVersion: "1.0.0" }).returning();
      return row!.id;
    };
    const withHeartbeat = await add("거실");
    const withBatch = await add("안방");
    await add("예전 카메라");
    await db.insert(deviceHeartbeats).values({ deviceId: withHeartbeat, receivedAt: new Date(`${DATE}T10:00:00+09:00`), batteryPct: 80, isCharging: true, actualFps: 15, isWsConnected: true, isCameraOk: true, isTooDark: false });
    await db.insert(activityBatches).values({ deviceId: withBatch, recipientId, hourStart: new Date(`${DATE}T09:00:00+09:00`), buckets: [] });
    await run(recipientId, mock());
    const [report] = await reportsOf(recipientId);
    const byCamera = (report!.content as { activity: { byCamera: Array<{ deviceId: string }> } }).activity.byCamera;
    expect(byCamera.map((camera) => camera.deviceId).sort()).toEqual([withHeartbeat, withBatch].sort());
  });

  // ── 평소 대비 비교 (#189, 명세 04 F-RPT-11) ────────────────────────────────

  describe("평소 대비 비교 (#189)", () => {
    const baselineConfig = () => ({ days: loadConfig().lying.baseline_days, ratio: loadConfig().lying.baseline_ratio });
    /** 그날 09시 한 시간 묶음: 누움 `lyingMin`분, 나머지는 서 있음. */
    const hourOf = (deviceId: string, recipientId: string, day: string, lyingMin: number) => ({
      deviceId,
      recipientId,
      hourStart: new Date(`${day}T09:00:00+09:00`),
      buckets: Array.from({ length: 60 }, (_, i) => (i < lyingMin ? bucket(0, 0, 60, 0) : bucket(60, 0, 0, 0))),
    });
    /** `DATE` 전날부터 `days`일의 날짜(오래된 날짜부터). */
    const pastDays = (days: number) => Array.from({ length: days }, (_, i) => new Date(new Date(`${DATE}T00:00:00Z`).getTime() - (days - i) * 86_400_000).toISOString().slice(0, 10));
    const contentOf = async (recipientId: string) => {
      const [report] = await reportsOf(recipientId);
      return {
        report: report!,
        baseline: (report!.content as { activity: { baseline: unknown } }).activity.baseline,
        codes: (report!.anomalyReasons as Array<{ code: string }>).map((entry) => entry.code),
      };
    };

    it("지난 7일 묶음이 있으면 평균과 배수가 들어가고, 누움이 2배 이상이면 LYING_DOUBLED가 붙으며 담당자 알림은 보고서 검토 알림뿐이다", async () => {
      const { days, ratio } = baselineConfig();
      expect({ days, ratio }).toEqual({ days: 7, ratio: 2 });
      const recipientId = await newRecipient();
      const camera = await addCamera(recipientId, "안방");
      const socialWorkerId = await assignSocialWorker(recipientId);
      // 8일 전(비교 기간 밖)은 누움 60분이라 평균에 들어가면 배수가 달라집니다.
      await db.insert(activityBatches).values([hourOf(camera, recipientId, pastDays(8)[0]!, 60), ...pastDays(7).map((day) => hourOf(camera, recipientId, day, 10)), hourOf(camera, recipientId, DATE, 25)]);
      expect(await run(recipientId, mock(), DATE, undefined, baselineConfig())).toBe("PROCESSED");
      const result = await contentOf(recipientId);
      expect(result.baseline).toEqual({ days: 7, postureMinutesAvg: { standing: 50, sitting: 0, lying: 10, absent: 0 }, lyingRatio: 2.5 });
      expect(result.codes).toContain("LYING_DOUBLED");
      expect(result.report.hasAnomaly).toBe(true);
      // 이 비교로 알림을 보내지 않습니다(명세 F-RPT-11). 보고서를 만들 때 생기는 `REPORT_PENDING`만 있습니다.
      expect((await notificationsOf(socialWorkerId)).map((row) => row.type)).toEqual(["REPORT_PENDING"]);
    });

    it("묶음이 있는 날이 7일보다 적으면 baseline이 null(비교 자료 부족)이고 LYING_DOUBLED가 없다", async () => {
      const recipientId = await newRecipient();
      const camera = await addCamera(recipientId, "안방");
      await db.insert(activityBatches).values([...pastDays(6).map((day) => hourOf(camera, recipientId, day, 10)), hourOf(camera, recipientId, DATE, 60)]);
      expect(await run(recipientId, mock(), DATE, undefined, baselineConfig())).toBe("PROCESSED");
      const result = await contentOf(recipientId);
      expect(result.baseline).toBeNull();
      expect(result.codes).not.toContain("LYING_DOUBLED");
    });
  });
});
