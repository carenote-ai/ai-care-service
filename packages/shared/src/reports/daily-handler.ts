import { ReportGeneratePayload } from "@ai-care/contracts";
import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lt } from "drizzle-orm";
import * as schema from "../db/schema/index.js";
import { buildAliases, createPersonalInfoMasker } from "../documents/pseudonymize.js";
import { computeRecipientDayStats } from "../devices/device-uptime.js";
import { findServerDownRanges } from "../devices/server-alive.js";
import { loadRelatedNames } from "../documents/related-names.js";
import type { MessageHandler } from "../queue/consumer.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import { createOutboxContext, type DbExecutor, type OutboxDatabase } from "../queue/outbox.js";
import type { BaselineConfig } from "./baseline.js";
import type { DailyActivityBatch, DailyIncident, DailyVisitLog } from "./daily-content.js";
import { generateDailyReport, type GeneratedDailyReport, type GenerateDailyReportDeps } from "./generate-daily.js";
import { decideIncidentHandling } from "./incident-handling.js";
import { requestReportPendingNotifications } from "./notify.js";

// `REPORT_GENERATE`(일일) 처리 (명세 04 F-RPT-01, 이슈 #116 중간발표 범위 2~5번).
// 순서: 그날의 `CONFIRMED` 안부확인, 당일 사건, 활동 요약 묶음(#380)을 읽음(셋 다 없으면 만들지 않음, F-RPT-01 3번) → `GENERATING` 행(같은 날짜가 이미 있으면 건너뜀) →
// 이름을 가명으로 바꿔 LLM으로 원본용·보호자용 문장을 만들고(`generateDailyReport`, #115) → 코드가 채운 부분과 합쳐 `PENDING_REVIEW`. LLM이 끝내 실패하면 `ai_status='FAILED'`와 `AI_GENERATION_FAILED`로 코드가 채운 부분만 둡니다.
// `PENDING_REVIEW`로 바꾼 트랜잭션에서 배정 사회복지사의 `REPORT_PENDING` 알림도 만듭니다(발송은 API의 아웃박스 재발송). 정해진 시각 실행(#153)·보호자용 전달본(#140)은 여기 없습니다.

const { activityBatches, devices, emergencyCalls, incidentActions, incidents, recipients, reportRevisions, reports, users, visitLogs } = schema;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export type DailyReportOutcome =
  | { kind: "SKIP"; reason: "NOT_DAILY" | "NO_RECIPIENT" | "EXISTS" | "NO_INPUT" }
  | ({ kind: "GENERATED"; reportId: string; recipientId: string; date: string; revision: number } & GeneratedDailyReport);

export interface DailyReportDeps extends GenerateDailyReportDeps {
  db: OutboxDatabase;
  /** 가동률 기준과 서버 꺼짐 판정 간격(`report.low_uptime_pct`, `report.server_down_gap_sec`, #766). 없으면 `LOW_UPTIME`을 판정하지 않고 꺼진 시간도 빼지 않습니다. */
  uptime?: { lowUptimePct: number; serverDownGapSec: number };
  /** 평소 대비 비교 기간과 누움 배수(`lying.baseline_days`, `lying.baseline_ratio`, #189). 없으면 평소 대비를 만들지 않습니다. */
  baseline?: BaselineConfig;
}

export function createDailyReportHandler(deps: DailyReportDeps): MessageHandler<DailyReportOutcome, void> {
  const { db, logger } = deps;

  async function execute(message: Parameters<MessageHandler<DailyReportOutcome>["execute"]>[0]): Promise<DailyReportOutcome> {
    const payload = ReportGeneratePayload.safeParse(message.payload);
    if (!payload.success || payload.data.reportType !== "DAILY") {
      return { kind: "SKIP", reason: "NOT_DAILY" };
    }
    const { recipientId, date, revision } = payload.data;
    const [recipient] = await db
      .select({ name: recipients.name, code: recipients.recipientCode, birthDate: recipients.birthDate, addressRegion: recipients.addressRegion })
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
    // 평소 대비(#189): 그날 전날부터 `lying.baseline_days`일의 묶음. 첫날 0시를 넘는 전날 23시대 묶음도 읽습니다. 그날 자료가 없으면 비교하지 않아 읽지 않습니다.
    const pastBatchRows: DailyActivityBatch[] =
      deps.baseline && batchRows.length > 0
        ? await db
            .select({ deviceId: activityBatches.deviceId, cameraLabel: devices.label, hourStart: activityBatches.hourStart, buckets: activityBatches.buckets })
            .from(activityBatches)
            .innerJoin(devices, eq(devices.id, activityBatches.deviceId))
            .where(
              and(
                eq(activityBatches.recipientId, recipientId),
                gt(activityBatches.hourStart, new Date(dayStart.getTime() - deps.baseline.days * DAY_MS - HOUR_MS)),
                lt(activityBatches.hourStart, dayStart),
              ),
            )
            .orderBy(asc(activityBatches.hourStart), asc(activityBatches.deviceId))
        : [];
    // 반려 뒤 다시 만드는 판(2 이상)은 행이 이미 `GENERATING`이라, 자료가 없어도 만들어야 멈춘 채 남지 않습니다.
    if (revision === 1 && logRows.length === 0 && incidentRows.length === 0 && batchRows.length === 0) {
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
      // 서버가 꺼져 있던 시간(생존 신호가 끊긴 구간)은 가동률 분모에서 뺍니다(명세 02 F-DEV-04).
      cameras: await computeRecipientDayStats(db, {
        recipientId,
        dayStart,
        excludedRanges: deps.uptime ? await findServerDownRanges(db, { from: dayStart, to: new Date(dayStart.getTime() + DAY_MS), gapSec: deps.uptime.serverDownGapSec }) : [],
        includeDeviceIds: [...new Set(batchRows.map((row) => row.deviceId))],
      }),
      lowUptimePct: deps.uptime?.lowUptimePct,
      baselineConfig: deps.baseline,
      pastActivityBatches: pastBatchRows,
    };
    // 이름은 가명으로(대상자·쓴 생활지원사·배정 담당자·보호자), 메모 속 전화번호·주소 등은 자리표로 바꿔 보냅니다.
    const names = await loadRelatedNames(db, recipientId);
    const aliases = buildAliases({ recipientName: recipient.name, careWorkerNames: logRows.map((row) => row.careWorkerName), ...names });
    const generated = await generateDailyReport(deps, input, createPersonalInfoMasker(aliases, recipient), message.traceId);
    return { kind: "GENERATED", reportId, recipientId, date, revision, ...generated };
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
        promptVersion: outcome.promptVersion,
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
    const ctx = createOutboxContext(tx);
    // 반려 뒤 다시 만든 판은 반려한 사회복지사에게 알립니다(F-RPT-06 5번). 날짜마다 한 번만 알리는 처음 판의 규칙을 쓰면 빠집니다.
    const [rejector] = outcome.revision > 1 ? await tx.select({ userId: reports.reviewedBy }).from(reports).where(and(eq(reports.id, outcome.reportId), isNotNull(reports.rejectedAt))) : [];
    if (rejector?.userId) {
      await requestGeneralNotification(ctx, { userId: rejector.userId, type: "REPORT_PENDING", reference: { kind: "report", id: outcome.reportId }, traceId: message.traceId });
    } else {
      await requestReportPendingNotifications(ctx, { recipientId: outcome.recipientId, reportId: outcome.reportId, date: outcome.date, traceId: message.traceId });
    }
    logger.info("일일 리포트 생성", { traceId: message.traceId, reportId: outcome.reportId, aiStatus: outcome.aiStatus, anomalyCount: outcome.anomalies.length });
  }

  return { execute, commit };
}
