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

const { reportDeliveries, reports } = schema;

export interface ReportDeliveryJobDeps {
  db: OutboxDatabase;
  outbox: Pick<Outbox, "transaction">;
  logger: Logger;
  sendOpsAlert: SendOpsAlert;
}

export function runReportDeliveryJob(deps: ReportDeliveryJobDeps & { runDate: string }): Promise<JobRunOutcome<{ expired: number; requeued: number }>> {
  return runDailyJob({
    db: deps.db,
    logger: deps.logger,
    jobName: JOB_NAMES.REPORT_DELIVERY_REQUEUE,
    runDate: deps.runDate,
    run: async () => ({ expired: await expireStuckDeliveries(deps), requeued: await requeueUndeliveredReports(deps) }),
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
