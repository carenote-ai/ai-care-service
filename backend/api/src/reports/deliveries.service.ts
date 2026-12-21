import { idempotencyKey, ReportDeliveryFailureReason, type ReportDeliveriesResponse, type ReportDeliveryItem, type ReportResendResponse } from "@ai-care/contracts";
import { appErrorOf, createAuditLog, notFound } from "@ai-care/shared";
import { createAuditStore, schema } from "@ai-care/shared/db";
import { createEnvelope } from "@ai-care/shared/queue";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { assertRecipientAccess } from "../auth/assignment.js";
import type { ReportActor, ReportsDeps } from "./reports.service.js";
import * as repo from "./reports.repository.js";

// 전달 현황·재전송·기관 PDF 내려받기 (명세 04 F-RPT-08, 06장 2, 이슈 #143). 배정된 사회복지사만 씁니다(역할은 라우터, 배정은 여기).
// 재전송은 요청 본문이 없고, 승인 당시에 만든 전달 기록의 받는 사람에게만 다시 보냅니다(보안 SR-09).

const { agencies, guardians, reportDeliveries, reports, users } = schema;

export interface ReportDeliveryDeps {
  /** `report.resend_max_count` */
  resendMaxCount: number;
  /** 기관 PDF가 있는 S3. `null`이면 내려받기는 404입니다. */
  attachments: { get(key: string): Promise<Uint8Array> } | null;
}

/** contracts의 값 목록을 그대로 씁니다. 사유가 늘어도 여기를 따로 고치지 않습니다(#901). */
const FAILURE_REASONS: readonly string[] = ReportDeliveryFailureReason.options;

export function createReportDeliveriesService(deps: ReportsDeps & ReportDeliveryDeps) {
  const { db, outbox } = deps;
  const audit = createAuditLog({ store: createAuditStore(db) });

  const loadReport = async (actor: ReportActor, reportId: string) => {
    const report = await repo.findReport(db, reportId);
    if (!report) throw notFound();
    await assertRecipientAccess(db, actor, report.recipientId);
    return report;
  };

  return {
    /** `GET /reports/{reportId}/deliveries` */
    async list(actor: ReportActor, reportId: string, traceId: string): Promise<ReportDeliveriesResponse> {
      const report = await loadReport(actor, reportId);
      await audit.record({
        action: "REPORT_VIEWED",
        actor: { type: "USER", id: actor.userId },
        targetId: report.id,
        result: "SUCCESS",
        detail: { reportType: report.type, status: report.status, view: "DELIVERIES" },
        traceId,
      });
      const rows = await db
        .select({ delivery: reportDeliveries, agencyName: agencies.name, guardianName: users.name })
        .from(reportDeliveries)
        .leftJoin(agencies, eq(agencies.id, reportDeliveries.agencyId))
        .leftJoin(users, eq(users.id, reportDeliveries.guardianUserId))
        .where(eq(reportDeliveries.reportId, report.id))
        .orderBy(asc(reportDeliveries.audience), asc(reportDeliveries.createdAt), asc(reportDeliveries.id));
      const items = rows.map(({ delivery, agencyName, guardianName }): ReportDeliveryItem => ({
        id: delivery.id,
        audience: delivery.audience as ReportDeliveryItem["audience"],
        channel: delivery.channel,
        recipientName: agencyName ?? guardianName ?? "",
        status: delivery.status,
        attemptCount: delivery.attemptCount,
        failureReason:
          delivery.status === "DELIVERY_FAILED" && delivery.lastError && FAILURE_REASONS.includes(delivery.lastError)
            ? (delivery.lastError as ReportDeliveryFailureReason)
            : null,
        deliveredAt: delivery.deliveredAt?.toISOString() ?? null,
        readAt: delivery.readAt?.toISOString() ?? null,
        hasAttachment: delivery.attachmentStorageKey !== null,
        resendRemaining: Math.max(0, deps.resendMaxCount - delivery.resendCount),
      }));
      return { status: report.status, items };
    },

    /**
     * `POST /reports/{reportId}/deliveries` — `DELIVERY_FAILED`에서만. 실패한 줄 가운데 횟수가 남은 줄을 `PENDING`으로 되돌리고 전달 작업을 다시 등록합니다.
     * 연결이 끊긴 보호자의 줄은 다시 보내지 않습니다. 보낼 줄이 없으면(횟수를 모두 씀, 보내는 중) 409 `REPORT_STATUS_CONFLICT`입니다.
     */
    async resend(actor: ReportActor, reportId: string, traceId: string): Promise<ReportResendResponse> {
      return outbox.transaction(async (ctx) => {
        const { tx } = ctx;
        const report = await repo.lockReport(tx, reportId);
        if (!report) throw notFound();
        await assertRecipientAccess(tx, actor, report.recipientId);
        const conflict = () => appErrorOf("REPORT_STATUS_CONFLICT", { status: report.status });
        if (report.status !== "DELIVERY_FAILED") throw conflict();

        // 처음 발송과 같은 조건입니다(연결 중이고 계정이 살아 있음).
        const linked = tx
          .select({ userId: guardians.userId })
          .from(guardians)
          .innerJoin(users, eq(users.id, guardians.userId))
          .where(and(eq(guardians.recipientId, report.recipientId), isNull(guardians.unlinkedAt), eq(users.status, "ACTIVE"), isNull(users.deletedAt)));
        const targets = await tx
          .update(reportDeliveries)
          .set({ status: "PENDING", resendCount: sql`${reportDeliveries.resendCount} + 1`, updatedAt: new Date() })
          .where(
            and(
              eq(reportDeliveries.reportId, report.id),
              eq(reportDeliveries.status, "DELIVERY_FAILED"),
              sql`${reportDeliveries.resendCount} < ${deps.resendMaxCount}`,
              sql`(${reportDeliveries.guardianUserId} IS NULL OR ${inArray(reportDeliveries.guardianUserId, linked)})`,
            ),
          )
          .returning();
        if (targets.length === 0) throw conflict();

        // 회차는 보고서의 재전송 횟수 합 + 1이라 늘 커집니다. 같은 회차의 키가 다시 나오지 않습니다.
        const [sum] = await tx
          .select({ total: sql<number>`coalesce(sum(${reportDeliveries.resendCount}), 0)::int` })
          .from(reportDeliveries)
          .where(eq(reportDeliveries.reportId, report.id));
        await ctx.enqueue({
          queue: "REPORT",
          message: createEnvelope({
            type: "REPORT_DELIVER",
            idempotencyKey: idempotencyKey.reportDeliver(report.id, (sum?.total ?? 0) + 1),
            traceId,
            incidentId: report.incidentId,
            payload: { reportId: report.id },
          }),
        });
        const log = createAuditLog({ store: createAuditStore(tx) });
        await log.recordMany(
          targets.map((row) => ({
            action: "REPORT_RESENT" as const,
            actor: { type: "USER" as const, id: actor.userId },
            targetId: report.id,
            result: "SUCCESS" as const,
            detail: { deliveryId: row.id, audience: row.audience, channel: row.channel, recipientUserId: row.guardianUserId, agencyId: row.agencyId },
            traceId,
          })),
        );
        await tx.update(reports).set({ updatedAt: new Date() }).where(eq(reports.id, report.id));
        return { status: report.status, resendCount: targets.length };
      });
    },

    /** `GET /report-deliveries/{deliveryId}/attachment` — 기관에 보낸 PDF. */
    async attachment(actor: ReportActor, deliveryId: string, traceId: string): Promise<{ filename: string; content: Uint8Array }> {
      const [delivery] = await db.select().from(reportDeliveries).where(eq(reportDeliveries.id, deliveryId)).limit(1);
      if (!delivery) throw notFound();
      const report = await loadReport(actor, delivery.reportId);
      if (!delivery.attachmentStorageKey || !deps.attachments) throw notFound();
      await audit.record({
        action: "REPORT_VIEWED",
        actor: { type: "USER", id: actor.userId },
        targetId: report.id,
        result: "SUCCESS",
        detail: { reportType: report.type, status: report.status, view: "ATTACHMENT", deliveryId: delivery.id },
        traceId,
      });
      return { filename: `report-${report.id}.pdf`, content: await deps.attachments.get(delivery.attachmentStorageKey) };
    },
  };
}
