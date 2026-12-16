import { idempotencyKey } from "@ai-care/contracts";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as schema from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import { createEnvelope } from "../queue/envelope.js";
import type { Outbox, OutboxDatabase } from "../queue/outbox.js";

// 전달 처리기가 생기기 전에 승인된 보고서를 다시 등록합니다 (이슈 #143 할 일 9번).
// 그때의 메시지는 처리기 없음으로 DLQ에 갔고 DLQ 보존 기간(14일)이 지났을 수 있어, DLQ 재투입이 아니라 DB를 기준으로 합니다.
// 승인 때와 같은 키(`REPORT_DELIVER:{id}:1`)를 써서, 남아 있던 메시지와 겹쳐도 한 번만 전달됩니다.

const { reports } = schema;

export async function requeueUndeliveredReports(deps: { db: OutboxDatabase; outbox: Pick<Outbox, "transaction">; logger: Logger }): Promise<{ count: number }> {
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
  return { count: rows.length };
}
