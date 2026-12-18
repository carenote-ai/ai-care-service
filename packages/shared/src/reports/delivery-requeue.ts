import { idempotencyKey } from "@ai-care/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { createAuditLog } from "../audit/log.js";
import { createAuditStore } from "../db/audit-store.js";
import * as schema from "../db/schema/index.js";
import { JOB_NAMES, runDailyJob, type JobRunOutcome } from "../jobs/job-runs.js";
import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import { createEnvelope } from "../queue/envelope.js";
import type { Outbox, OutboxDatabase } from "../queue/outbox.js";

// 하루 한 번 도는 전달 정리 작업입니다. `job_runs`로 워커가 여러 대여도 하루 한 번만 돕니다.
// 1) 전날 이전부터 `PENDING`인 줄을 실패로 닫습니다(워커가 죽거나 메시지가 DLQ로 간 경우. 그대로 두면 재전송도 재등록도 안 됩니다).
// 2) 전달 처리기가 생기기 전에 승인된 보고서를 다시 등록합니다 (이슈 #143 할 일 9번).
// 그때의 메시지는 처리기 없음으로 DLQ에 갔고 DLQ 보존 기간(14일)이 지났을 수 있어, DLQ 재투입이 아니라 DB를 기준으로 합니다.
// 승인 때와 같은 키(`REPORT_DELIVER:{id}:1`)를 써서, 남아 있던 메시지와 겹쳐도 한 번만 전달됩니다.
// 3) 전날까지 메일 하루 한도로 실패한(`MAIL_QUOTA_EXCEEDED`) 기관 전달을 사건 보고서부터 다시 보냅니다(위협 T-41, #901, 부록 B 359번 [제안]).
// 수동 재전송 횟수(`resend_count`)는 쓰지 않습니다. 받는 사람과 주소는 그 줄에 고정된 것 그대로입니다.

const { reportDeliveries, reports } = schema;

export interface ReportDeliveryJobDeps {
  db: OutboxDatabase;
  outbox: Pick<Outbox, "transaction">;
  logger: Logger;
  sendOpsAlert: SendOpsAlert;
}

export function runReportDeliveryJob(deps: ReportDeliveryJobDeps & { runDate: string }): Promise<JobRunOutcome<{ expired: number; requeued: number; quotaRequeued: number }>> {
  return runDailyJob({
    db: deps.db,
    logger: deps.logger,
    jobName: JOB_NAMES.REPORT_DELIVERY_REQUEUE,
    runDate: deps.runDate,
    run: async () => ({
      expired: await expireStuckDeliveries(deps),
      requeued: await requeueUndeliveredReports(deps),
      quotaRequeued: await requeueQuotaFailures(deps, deps.runDate),
    }),
  });
}

/** 한국 시간 오늘 0시(DB 시각) 전부터 `PENDING`인 줄을 `DELIVERY_FAILED`로 닫고 운영에 알립니다. 사회복지사가 다시 보낼 수 있게 됩니다. */
async function expireStuckDeliveries(deps: ReportDeliveryJobDeps): Promise<number> {
  const traceId = randomUUID();
  const expired = await deps.db.transaction(async (tx) => {
    const rows = await tx
      .update(reportDeliveries)
      .set({
        status: "DELIVERY_FAILED",
        lastError: sql`CASE WHEN ${reportDeliveries.channel} = 'EMAIL' THEN 'MAIL_SEND_FAILED' ELSE 'PUSH_REQUEST_FAILED' END`,
      })
      .where(
        and(
          eq(reportDeliveries.status, "PENDING"),
          sql`${reportDeliveries.updatedAt} < (date_trunc('day', now() AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul')`,
        ),
      )
      .returning();
    const audit = createAuditLog({ store: createAuditStore(tx) });
    await audit.recordMany(
      rows.map((row) => ({
        action: "REPORT_DELIVERED" as const,
        actor: { type: "SYSTEM" as const },
        targetId: row.reportId,
        result: "FAILURE" as const,
        detail: { deliveryId: row.id, audience: row.audience, channel: row.channel, recipientUserId: row.guardianUserId, agencyId: row.agencyId },
        traceId,
      })),
    );
    const reportIds = [...new Set(rows.map((row) => row.reportId))];
    if (reportIds.length > 0) {
      await tx
        .update(reports)
        .set({ status: "DELIVERY_FAILED" })
        .where(
          and(
            inArray(reports.id, reportIds),
            eq(reports.status, "APPROVED"),
            sql`NOT EXISTS (SELECT 1 FROM report_deliveries d WHERE d.report_id = ${reports.id} AND d.status = 'PENDING')`,
          ),
        );
    }
    return rows;
  });
  for (const reportId of new Set(expired.map((row) => row.reportId))) {
    const row = expired.find((entry) => entry.reportId === reportId);
    await deps.sendOpsAlert({
      kind: "REPORT_DELIVERY_FAILED",
      subjectId: reportId,
      messageType: "REPORT_DELIVER",
      reason: row?.channel === "EMAIL" ? "MAIL_SEND_FAILED" : "PUSH_REQUEST_FAILED",
      discriminator: traceId.slice(0, 8),
      traceId,
    });
  }
  return expired.length;
}

async function requeueUndeliveredReports(deps: ReportDeliveryJobDeps): Promise<number> {
  const rows = await deps.db
    .select({ id: reports.id, incidentId: reports.incidentId })
    .from(reports)
    .where(
      sql`${reports.status} = 'APPROVED'
        AND NOT EXISTS (SELECT 1 FROM report_deliveries d WHERE d.report_id = ${reports.id})
        AND NOT EXISTS (SELECT 1 FROM processed_messages p WHERE p.idempotency_key = 'REPORT_DELIVER:' || ${reports.id} || ':1')`,
    );
  if (rows.length > 0) {
    const traceId = randomUUID();
    await deps.outbox.transaction(async (ctx) => {
      for (const report of rows) {
        await ctx.enqueue({
          queue: "REPORT",
          message: createEnvelope({
            type: "REPORT_DELIVER",
            idempotencyKey: idempotencyKey.reportDeliver(report.id, 1),
            traceId,
            incidentId: report.incidentId,
            payload: { reportId: report.id },
          }),
        });
      }
    });
    deps.logger.info("전달 기록이 없는 승인 보고서의 전달 작업을 다시 등록함", { count: rows.length, traceId });
  }
  return rows.length;
}

/**
 * 메일 하루 한도로 실패한 기관 전달을 `PENDING`으로 되돌리고 보고서마다 `REPORT_DELIVER`를 등록합니다. 사건 보고서를 먼저 등록합니다.
 * 오늘(KST) 실패한 줄은 오늘 한도가 그대로라 건너뜁니다. 회차는 실행 날짜(예: 20261219)라 수동 재전송 회차(재전송 횟수 합 + 1)와 겹치지 않고,
 * 작업이 하루 한 번(`job_runs`)이라 같은 날 같은 키가 다시 나오지 않습니다.
 */
async function requeueQuotaFailures(deps: ReportDeliveryJobDeps, runDate: string): Promise<number> {
  const round = Number(runDate.replaceAll("-", ""));
  const traceId = randomUUID();
  const reopened = await deps.outbox.transaction(async (ctx) => {
    const rows = await ctx.tx
      .update(reportDeliveries)
      .set({ status: "PENDING", updatedAt: new Date() })
      .where(
        and(
          eq(reportDeliveries.status, "DELIVERY_FAILED"),
          eq(reportDeliveries.channel, "EMAIL"),
          eq(reportDeliveries.lastError, "MAIL_QUOTA_EXCEEDED"),
          sql`${reportDeliveries.updatedAt} < (date_trunc('day', now() AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul')`,
          sql`EXISTS (SELECT 1 FROM reports r WHERE r.id = ${reportDeliveries.reportId} AND r.status = 'DELIVERY_FAILED')`,
        ),
      )
      .returning();
    if (rows.length === 0) return rows;
    const targets = await ctx.tx
      .select({ id: reports.id, type: reports.type, incidentId: reports.incidentId })
      .from(reports)
      .where(inArray(reports.id, [...new Set(rows.map((row) => row.reportId))]));
    targets.sort((a, b) => Number(a.type !== "INCIDENT") - Number(b.type !== "INCIDENT"));
    for (const report of targets) {
      await ctx.enqueue({
        queue: "REPORT",
        message: createEnvelope({
          type: "REPORT_DELIVER",
          idempotencyKey: idempotencyKey.reportDeliver(report.id, round),
          traceId,
          incidentId: report.incidentId,
          payload: { reportId: report.id },
        }),
      });
    }
    await createAuditLog({ store: createAuditStore(ctx.tx) }).recordMany(
      rows.map((row) => ({
        action: "REPORT_RESENT" as const,
        actor: { type: "SYSTEM" as const },
        targetId: row.reportId,
        result: "SUCCESS" as const,
        detail: { deliveryId: row.id, audience: row.audience, channel: row.channel, recipientUserId: row.guardianUserId, agencyId: row.agencyId, reason: "MAIL_QUOTA_EXCEEDED" },
        traceId,
      })),
    );
    return rows;
  });
  if (reopened.length > 0) deps.logger.info("메일 하루 한도로 실패한 기관 전달을 다시 등록함", { count: reopened.length, traceId });
  return reopened.length;
}
