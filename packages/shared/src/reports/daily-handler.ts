import { type DailyReportLlmOutput, ReportGeneratePayload } from "@ai-care/contracts";
import { and, asc, eq, gt, gte, inArray, isNull, lt } from "drizzle-orm";
import * as schema from "../db/schema/index.js";
import type { LlmClient } from "../documents/llm.js";
import { containsAnyName, maskLabeledNames, replaceNames, restoreNames, type NameAlias } from "../documents/pseudonymize.js";
import type { Logger } from "../logger.js";
import type { MessageHandler } from "../queue/consumer.js";
import type { DbExecutor, OutboxDatabase } from "../queue/outbox.js";
import { buildDailyReportContent, type DailyActivityBatch, type DailyIncident, type DailyVisitLog } from "./daily-content.js";
import { decideIncidentHandling } from "./incident-handling.js";
import { buildDailyReportUserPrompt, DAILY_REPORT_PROMPT_VERSION, generateDailyReportText } from "./prompt.js";

// `REPORT_GENERATE`(일일) 처리 (명세 04 F-RPT-01, 이슈 #116 중간발표 범위 2~5번).
// 순서: 그날의 `CONFIRMED` 안부확인, 당일 사건, 활동 요약 묶음(#380)을 읽음(셋 다 없으면 만들지 않음, F-RPT-01 3번) → `GENERATING` 행(같은 날짜가 이미 있으면 건너뜀) →
// 이름을 가명으로 바꿔 LLM 한 번(실패하면 한 번 더) → 코드가 채운 부분과 합쳐 `PENDING_REVIEW`. LLM이 끝내 실패하면 `ai_status='FAILED'`와 `AI_GENERATION_FAILED`로 코드가 채운 부분만 둡니다.
// 정해진 시각 실행(#153)·`REPORT_PENDING` 알림(#85)·입력 변경 처리·보호자용(#140)은 이 범위가 아닙니다.

const { activityBatches, devices, emergencyCalls, incidentActions, incidents, recipients, reportRevisions, reports, users, visitLogs } = schema;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export type DailyReportOutcome =
  | { kind: "SKIP"; reason: "NOT_DAILY" | "NO_RECIPIENT" | "EXISTS" | "NO_INPUT" }
  | {
      kind: "GENERATED";
      reportId: string;
      revision: number;
      content: ReturnType<typeof buildDailyReportContent>["content"];
      anomalies: ReturnType<typeof buildDailyReportContent>["anomalies"];
      aiStatus: "OK" | "FAILED";
      modelName: string | null;
      generationMs: number;
    };

export interface DailyReportDeps {
  db: OutboxDatabase;
  /** `null`이면 LLM이 꺼진 것으로 보고 `AI_GENERATION_FAILED`로 끝납니다. */
  llm: LlmClient | null;
  logger: Logger;
}

export function createDailyReportHandler(deps: DailyReportDeps): MessageHandler<DailyReportOutcome, void> {
  const { db, llm, logger } = deps;

  async function execute(message: Parameters<MessageHandler<DailyReportOutcome>["execute"]>[0]): Promise<DailyReportOutcome> {
    const payload = ReportGeneratePayload.safeParse(message.payload);
    if (!payload.success || payload.data.reportType !== "DAILY") {
      return { kind: "SKIP", reason: "NOT_DAILY" };
    }
    const { recipientId, date, revision } = payload.data;
    const [recipient] = await db
      .select({ name: recipients.name, code: recipients.recipientCode })
      .from(recipients)
      .where(eq(recipients.id, recipientId))
      .limit(1);
    if (!recipient) {
      return { kind: "SKIP", reason: "NO_RECIPIENT" };
    }

    // 확정된 안부확인만 읽습니다(`DRAFT`·다른 날짜·대체된 기록은 제외).
    const logRows = await db
      .select({
        id: visitLogs.id,
        startTime: visitLogs.startTime,
        endTime: visitLogs.endTime,
        serviceType: visitLogs.serviceType,
        health: visitLogs.health,
        mealStatus: visitLogs.mealStatus,
        mealCount: visitLogs.mealCount,
        medication: visitLogs.medication,
        emotion: visitLogs.emotion,
        specialNote: visitLogs.specialNote,
        memo: visitLogs.memo,
        callResult: visitLogs.callResult,
        voiceAbnormality: visitLogs.voiceAbnormality,
        careWorkerName: users.name,
      })
      .from(visitLogs)
      .innerJoin(users, eq(users.id, visitLogs.careWorkerId))
      .where(and(eq(visitLogs.recipientId, recipientId), eq(visitLogs.visitDate, date), eq(visitLogs.status, "CONFIRMED"), isNull(visitLogs.supersededById)))
      .orderBy(asc(visitLogs.startTime), asc(visitLogs.createdAt));
    // 대상 기간은 한국 시간 그날 00:00~24:00입니다.
    const dayStart = new Date(`${date}T00:00:00+09:00`);
    const incidentRows = await db
      .select({
        id: incidents.id,
        displayNo: incidents.displayNo,
        type: incidents.type,
        status: incidents.status,
        recheckResult: incidents.recheckResult,
        outcome: incidents.outcome,
        detectedAt: incidents.detectedAt,
        isTest: incidents.isTest,
      })
      .from(incidents)
      .where(
        and(
          eq(incidents.recipientId, recipientId),
          gte(incidents.detectedAt, dayStart),
          lt(incidents.detectedAt, new Date(dayStart.getTime() + DAY_MS)),
          // 관리자 모의 낙상(F-ADM-05)으로 만든 사건은 실제 대상자에게 일어난 일이 아니라 넣지 않고 "사건"으로도 세지 않습니다(명세 04 F-RPT-01, 부록 B 296번).
          isNull(incidents.mockFallScenario),
        ),
      )
      .orderBy(asc(incidents.detectedAt));
    // 활동 요약은 1시간 묶음이라 전날 23시대에 시작해 그날 0시를 넘는 묶음도 읽고, 그날 안의 1분만 셉니다(`summarizeActivity`).
    // 폐기된 기기의 묶음도 그날 기록이므로 셉니다.
    const batchRows: DailyActivityBatch[] = await db
      .select({ deviceId: activityBatches.deviceId, cameraLabel: devices.label, hourStart: activityBatches.hourStart, buckets: activityBatches.buckets })
      .from(activityBatches)
      .innerJoin(devices, eq(devices.id, activityBatches.deviceId))
      .where(
        and(
          eq(activityBatches.recipientId, recipientId),
          gt(activityBatches.hourStart, new Date(dayStart.getTime() - HOUR_MS)),
          lt(activityBatches.hourStart, new Date(dayStart.getTime() + DAY_MS)),
        ),
      )
      .orderBy(asc(activityBatches.hourStart), asc(activityBatches.deviceId));
    if (logRows.length === 0 && incidentRows.length === 0 && batchRows.length === 0) {
      logger.info("안부확인·사건·활동 요약이 없는 날이라 보고서를 만들지 않음", { traceId: message.traceId, date });
      return { kind: "SKIP", reason: "NO_INPUT" };
    }
    const incidentIds = incidentRows.map((row) => row.id);
    const incidentReports = incidentIds.length > 0 ? await db.select({ incidentId: reports.incidentId, id: reports.id }).from(reports).where(inArray(reports.incidentId, incidentIds)) : [];
    // 처리(어떻게 끝났나)를 고르려고 119 접수 사유와 담당자 조치를 읽기만 합니다.
    const calls = incidentIds.length > 0 ? await db.select({ incidentId: emergencyCalls.incidentId, trigger: emergencyCalls.trigger }).from(emergencyCalls).where(inArray(emergencyCalls.incidentId, incidentIds)) : [];
    const actions =
      incidentIds.length > 0
        ? await db
            .select({ incidentId: incidentActions.incidentId, actionType: incidentActions.actionType })
            .from(incidentActions)
            .where(inArray(incidentActions.incidentId, incidentIds))
            .orderBy(asc(incidentActions.actedAt), asc(incidentActions.createdAt))
        : [];

    // `GENERATING` 행. 같은 날짜의 보고서가 이미 끝났으면 만들지 않고, 이전 처리가 도중에 끊겨 `GENERATING`으로 남은 행만 이어받습니다.
    const inserted = await db
      .insert(reports)
      .values({
        type: "DAILY",
        recipientId,
        reportDate: date,
        status: "GENERATING",
        revision,
        // 가상 대상자(`TEST-` 번호)와 가상 사건만 있는 날은 시험 보고서입니다.
        isTest: recipient.code.startsWith("TEST-") || incidentRows.some((row) => row.isTest),
      })
      .onConflictDoNothing({ target: [reports.type, reports.recipientId, reports.reportDate] })
      .returning({ id: reports.id });
    let reportId = inserted[0]?.id;
    if (!reportId) {
      const [existing] = await db
        .select({ id: reports.id, status: reports.status, content: reports.content })
        .from(reports)
        .where(and(eq(reports.type, "DAILY"), eq(reports.recipientId, recipientId), eq(reports.reportDate, date)))
        .limit(1);
      if (!existing || existing.status !== "GENERATING" || existing.content !== null) {
        logger.info("같은 날짜의 보고서가 있어 만들지 않음", { traceId: message.traceId, date });
        return { kind: "SKIP", reason: "EXISTS" };
      }
      reportId = existing.id;
    }

    const input = {
      date,
      recipientName: recipient.name,
      visitLogs: logRows satisfies DailyVisitLog[],
      incidents: incidentRows.map(({ recheckResult, isTest: _isTest, ...row }) => ({
        ...row,
        handling: decideIncidentHandling({
          status: row.status,
          recheckResult,
          emergencyTrigger: calls.find((call) => call.incidentId === row.id)?.trigger ?? null,
          actionTypes: actions.filter((action) => action.incidentId === row.id).map((action) => action.actionType),
        }),
        reportId: incidentReports.find((entry) => entry.incidentId === row.id)?.id ?? null,
      })) satisfies DailyIncident[],
      activityBatches: batchRows,
    };
    const started = Date.now();
    // 대상자는 "대상자A", 안부확인을 쓴 생활지원사는 이름마다 "지원사A", "지원사B"…로 바꿉니다.
    const workers = [...new Set(logRows.map((row) => row.careWorkerName))];
    const aliases: NameAlias[] = [
      { name: recipient.name, alias: "대상자A" },
      ...workers.map((name, index) => ({ name, alias: `지원사${String.fromCharCode(65 + (index % 26))}` })),
    ];
    const restore = (text: string) => restoreNames(text, aliases);
    const { output: ai, model } = await generate(input, aliases, message.traceId);
    const { content, anomalies } = buildDailyReportContent(input, ai, restore);
    return {
      kind: "GENERATED",
      reportId,
      revision,
      content,
      anomalies,
      aiStatus: ai ? "OK" : "FAILED",
      // 응답의 실제 모델 이름. 응답을 받지 못했으면 설정값(LLM이 꺼졌으면 null)입니다(결정 002, 이슈 #412).
      modelName: model ?? llm?.modelName ?? null,
      generationMs: Date.now() - started,
    };
  }

  /**
   * 이름을 가명으로 바꾼 입력으로 LLM을 부릅니다. LLM이 꺼졌거나 실패하거나 이름이 남으면 `output`이 `null`입니다.
   * `model`은 받은 응답의 실제 모델 이름이고, 응답을 받지 못했으면 `null`입니다.
   */
  async function generate(
    input: Parameters<typeof buildDailyReportContent>[0],
    aliases: NameAlias[],
    traceId: string,
  ): Promise<{ output: DailyReportLlmOutput | null; model: string | null }> {
    if (!llm) {
      return { output: null, model: null };
    }
    const mask = (text: string | null) => (text === null ? null : maskLabeledNames(replaceNames(text, aliases)));
    const prompt = buildDailyReportUserPrompt({
      date: input.date,
      visitLogs: input.visitLogs.map((log) => ({
        id: log.id,
        serviceType: log.serviceType,
        startTime: log.startTime,
        endTime: log.endTime,
        health: log.health,
        mealStatus: log.mealStatus,
        mealCount: log.mealCount,
        medication: log.medication,
        emotion: log.emotion,
        specialNote: log.specialNote,
        callResult: log.callResult,
        voiceAbnormality: log.voiceAbnormality,
        memo: mask(log.memo),
      })),
      incidents: input.incidents.map((incident) => ({ id: incident.id, type: incident.type, outcome: incident.outcome })),
      anomalies: detectedCodes(input),
    });
    if (containsAnyName(prompt, aliases)) {
      // 바꾸고도 이름이 남았다면 보내지 않습니다(로그에는 이름을 적지 않음).
      logger.error("이름을 바꾼 뒤에도 이름이 남아 LLM에 보내지 않음", { traceId });
      return { output: null, model: null };
    }
    const result = await generateDailyReportText(llm, prompt);
    if (!result.ok) {
      logger.warn("일일 리포트 문장 생성 실패", { traceId, reason: result.reason });
      return { output: null, model: result.model };
    }
    return { output: result.output, model: result.model };
  }

  async function commit(tx: DbExecutor, message: { traceId: string }, outcome: DailyReportOutcome): Promise<void> {
    if (outcome.kind !== "GENERATED") {
      return;
    }
    // 다른 처리가 먼저 끝냈으면(바뀐 행 0) 판 기록을 만들지 않습니다.
    const updated = await tx
      .update(reports)
      .set({
        status: "PENDING_REVIEW",
        content: outcome.content,
        aiStatus: outcome.aiStatus,
        modelName: outcome.modelName,
        promptVersion: DAILY_REPORT_PROMPT_VERSION,
        generationMs: outcome.generationMs,
        hasAnomaly: outcome.anomalies.length > 0,
        anomalyReasons: outcome.anomalies.map((anomaly) => ({ code: anomaly.code, text: anomaly.text })),
      })
      .where(and(eq(reports.id, outcome.reportId), eq(reports.status, "GENERATING")))
      .returning({ id: reports.id });
    if (updated.length === 0) {
      return;
    }
    await tx.insert(reportRevisions).values({ reportId: outcome.reportId, revision: outcome.revision, content: outcome.content, aiDraft: outcome.aiStatus === "OK" ? outcome.content : null, reason: "GENERATED", createdBy: null });
    logger.info("일일 리포트 생성", { traceId: message.traceId, reportId: outcome.reportId, aiStatus: outcome.aiStatus, anomalyCount: outcome.anomalies.length });
  }

  return { execute, commit };
}

function detectedCodes(input: Parameters<typeof buildDailyReportContent>[0]): Array<{ code: string; refId: string | null }> {
  return buildDailyReportContent(input, null).anomalies.filter((anomaly) => anomaly.code !== "AI_GENERATION_FAILED").map(({ code, refId }) => ({ code, refId }));
}
