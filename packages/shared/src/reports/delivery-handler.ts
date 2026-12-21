import { DailyReportContent, IncidentReportContent, ReportDeliverPayload, type ReportDeliveryFailureReason } from "@ai-care/contracts";
import { and, count, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { AuditAction } from "../audit/actions.js";
import { createAuditLog } from "../audit/log.js";
import { createAuditStore } from "../db/audit-store.js";
import * as schema from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import type { MessageHandler } from "../queue/consumer.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import type { Outbox, OutboxDatabase } from "../queue/outbox.js";
import { toAgencyDailyCopy, toAgencyIncidentCopy } from "./delivery-copy.js";
import { renderAgencyReportHtml } from "./delivery-render.js";
import { enqueueReportIndex } from "./enqueue.js";

// `REPORT_DELIVER` 처리 (명세 04 F-RPT-08, 이슈 #143). 받는 사람은 DB에 등록된 보호자와 기관 주소에서만 가져오고, 메시지에는 보고서 ID만 있습니다.
// 첫 처리 때 받는 사람마다 전달 기록(`PENDING`)을 만들어 승인 당시의 받는 사람을 고정하고, `DELIVERED`가 아닌 줄만 보냅니다.
// 기관 주소는 승인할 때 보고서에 고정한 값(`reports.approved_agency_email`)이고, 기관 줄에 복사해 둡니다(`recipient_address`).
// 재전송도 그 줄의 주소로 보냅니다. 승인 뒤에 기관 정보의 주소가 바뀌어도 바뀐 주소로는 가지 않습니다(F-RPT-08, #896).
// 보호자를 먼저 보내고(P0 순서), 기관 PDF 메일을 그 뒤에 보냅니다. 메일 제목·본문에는 보고서 종류·날짜·번호만 넣습니다(부록 B 42번, 보안 확인 전).
// 기관 메일은 하루(KST) 상한 안에서만 보내고, 일일 리포트는 사건 보고서 몫을 남겨 둡니다(위협 T-41, #901, 부록 B 359번 [제안]).
// 한도에 걸리면 워커 재시도 없이 `MAIL_QUOTA_EXCEEDED`로 끝내고, 다음 날 정기 전달 정리 작업이 다시 보냅니다(delivery-requeue.ts).

const { agencies, guardians, recipients, reportDeliveries, reports, users } = schema;

/** base64로 바꾼 첨부의 한도 (SES v2, 인프라 3.11). 외부 서비스의 고정 한도라 설정 키가 없습니다. */
export const ATTACHMENT_MAX_BASE64_BYTES = 40 * 1024 * 1024;

export interface ReportMail {
  to: string;
  subject: string;
  text: string;
  attachment: { filename: string; content: Uint8Array; contentType: string };
}

export interface ReportMailSender {
  send(mail: ReportMail): Promise<void>;
}

export interface ReportPdfRenderer {
  render(html: string): Promise<Uint8Array>;
}

export interface ReportPdfStorage {
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<Uint8Array>;
}

/** SES v2가 하루 발송 한도를 넘었을 때 던지는 오류 이름. 운영 계정에서 확인하지 못했습니다(PR 본문, 인프라 확인). */
const SES_QUOTA_ERROR_NAMES: ReadonlySet<string> = new Set(["LimitExceededException"]);

export interface ReportMailQuota {
  /** `report.mail_daily_limit` */
  dailyLimit: number;
  /** `report.mail_incident_reserve`. 일일 리포트는 `dailyLimit - incidentReserve`까지만 보냅니다. */
  incidentReserve: number;
}

export const reportPdfKey = (reportId: string, revision: number): string => `reports/${reportId}/agency-${revision}.pdf`;

export interface ReportDeliverDeps {
  db: OutboxDatabase;
  outbox: Pick<Outbox, "transaction">;
  storage: ReportPdfStorage;
  /** `null`이면 메일 설정이 없는 것으로 보고 기관 전달을 실패로 남깁니다. */
  mailer: ReportMailSender | null;
  pdf: ReportPdfRenderer;
  /** 한 메시지를 받아 보는 횟수(처음 포함). 그만큼 실패하면 `DELIVERY_FAILED`로 끝냅니다. */
  maxAttempts: number;
  /** 기관 메일 하루 상한과 사건 보고서 몫 */
  mailQuota: ReportMailQuota;
  sendOpsAlert: SendOpsAlert;
  logger: Logger;
}

type ReportRow = typeof reports.$inferSelect;
type DeliveryRow = typeof reportDeliveries.$inferSelect;

class DeliveryFailure extends Error {
  constructor(readonly reason: ReportDeliveryFailureReason) {
    super(reason);
    this.name = "DeliveryFailure";
  }
}

const reportTitle = (report: ReportRow): string => (report.type === "DAILY" ? "일일 케어 리포트" : "낙상 사건 보고서");

const reportDateOf = (report: ReportRow): string =>
  report.reportDate ?? new Date((report.approvedAt ?? report.createdAt).getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

export function createReportDeliverHandler(deps: ReportDeliverDeps): MessageHandler<string | null, void> {
  const { db, logger } = deps;

  /** 받는 사람별 감사 로그. 결과 기록과 같은 트랜잭션에 넣습니다. */
  const audit = (tx: Parameters<typeof createAuditStore>[0], row: DeliveryRow, result: "SUCCESS" | "FAILURE", traceId: string) => {
    const action: AuditAction = "REPORT_DELIVERED";
    return createAuditLog({ store: createAuditStore(tx) }).record({
      action,
      actor: { type: "SYSTEM" },
      targetId: row.reportId,
      result,
      detail: { deliveryId: row.id, audience: row.audience, channel: row.channel, recipientUserId: row.guardianUserId, agencyId: row.agencyId },
      traceId,
    });
  };

  async function createRows(report: ReportRow): Promise<void> {
    // 주소는 지금의 기관 정보가 아니라 승인 때 고정한 값입니다. 기관 ID는 전달 기록의 대상 표시용입니다.
    const [agency] = await db
      .select({ id: agencies.id })
      .from(recipients)
      .innerJoin(agencies, eq(agencies.id, recipients.agencyId))
      .where(eq(recipients.id, report.recipientId))
      .limit(1);
    const approvedEmail = report.approvedAgencyEmail?.trim() ?? "";
    const linked = await db
      .select({ userId: guardians.userId })
      .from(guardians)
      .innerJoin(users, eq(users.id, guardians.userId))
      .where(and(eq(guardians.recipientId, report.recipientId), isNull(guardians.unlinkedAt), eq(users.status, "ACTIVE"), isNull(users.deletedAt)));
    const base = { reportId: report.id, status: "PENDING" as const };
    const rows: (typeof reportDeliveries.$inferInsert)[] = [...new Set(linked.map((entry) => entry.userId))].map((userId) => ({
      ...base,
      audience: "GUARDIAN" as const,
      channel: "APP_PUSH" as const,
      guardianUserId: userId,
    }));
    if (agency && approvedEmail !== "") {
      rows.push({ ...base, audience: "AGENCY", channel: "EMAIL", agencyId: agency.id, recipientAddress: approvedEmail });
    }
    if (rows.length > 0) {
      await db.insert(reportDeliveries).values(rows).onConflictDoNothing();
    }
  }

  async function markFailed(row: DeliveryRow, reason: ReportDeliveryFailureReason, traceId: string): Promise<void> {
    await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(reportDeliveries)
        .set({ status: "DELIVERY_FAILED", lastError: reason, attemptCount: row.attemptCount + 1, updatedAt: new Date() })
        .where(and(eq(reportDeliveries.id, row.id), ne(reportDeliveries.status, "DELIVERED")))
        .returning({ id: reportDeliveries.id });
      if (updated) await audit(tx, row, "FAILURE", traceId);
    });
  }

  /** 보호자: 앱 일반 푸시로 도착만 알립니다. 알림과 전달 기록이 한 트랜잭션입니다. */
  async function deliverGuardian(row: DeliveryRow, revision: number, userId: string, traceId: string): Promise<void> {
    await deps.outbox.transaction(async (ctx) => {
      const [updated] = await ctx.tx
        .update(reportDeliveries)
        .set({ status: "DELIVERED", lastError: null, deliveredAt: new Date(), attemptCount: row.attemptCount + 1, updatedAt: new Date() })
        .where(and(eq(reportDeliveries.id, row.id), ne(reportDeliveries.status, "DELIVERED")))
        .returning({ id: reportDeliveries.id });
      if (!updated) return;
      await requestGeneralNotification(ctx, { userId, type: "REPORT_DELIVERED", reference: { kind: "report", id: row.reportId }, traceId });
      // 전달에 성공한 보호자용 전달본만 색인합니다(F-CHAT-01 1번).
      await enqueueReportIndex(ctx, { reportId: row.reportId, revision, audience: "GUARDIAN", guardianUserId: userId, traceId });
      await audit(ctx.tx, row, "SUCCESS", traceId);
    });
  }

  /** 승인 시점의 기관용 전달본 PDF. 한 번 저장한 것은 다시 만들지 않습니다(재전송에도 같은 파일). */
  async function agencyPdf(report: ReportRow, row: DeliveryRow): Promise<{ key: string; content: Uint8Array }> {
    if (row.attachmentStorageKey) {
      return { key: row.attachmentStorageKey, content: await deps.storage.get(row.attachmentStorageKey) };
    }
    let copy: object;
    if (report.type === "DAILY") {
      const [approver] = report.reviewedBy ? await db.select({ name: users.name }).from(users).where(eq(users.id, report.reviewedBy)).limit(1) : [];
      copy = toAgencyDailyCopy(DailyReportContent.parse(report.content), {
        approvedByName: approver?.name ?? "",
        approvedAt: report.approvedAt?.toISOString() ?? "",
      });
    } else {
      copy = toAgencyIncidentCopy(IncidentReportContent.parse(report.content));
    }
    const content = await deps.pdf.render(renderAgencyReportHtml({ title: reportTitle(report), isTest: report.isTest, copy }));
    const key = reportPdfKey(report.id, report.revision);
    await deps.storage.put(key, content, "application/pdf");
    await db.update(reportDeliveries).set({ attachmentStorageKey: key, updatedAt: new Date() }).where(eq(reportDeliveries.id, row.id));
    return { key, content };
  }

  /** 오늘(KST 0시부터, DB 시각) 기관에 보낸 보고서 메일 수. 보낸 기록(`DELIVERED`)으로 셉니다. */
  async function agencyMailsSentToday(): Promise<number> {
    const [row] = await db
      .select({ sent: count() })
      .from(reportDeliveries)
      .where(
        and(
          eq(reportDeliveries.channel, "EMAIL"),
          eq(reportDeliveries.status, "DELIVERED"),
          sql`${reportDeliveries.deliveredAt} >= (date_trunc('day', now() AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul')`,
        ),
      );
    return row?.sent ?? 0;
  }

  async function deliverAgency(report: ReportRow, row: DeliveryRow, traceId: string): Promise<void> {
    // 사건 보고서는 상한까지, 일일 리포트는 사건 보고서 몫을 뺀 만큼까지 보냅니다. PDF를 만들기 전에 봅니다.
    const { dailyLimit, incidentReserve } = deps.mailQuota;
    const allowed = report.type === "INCIDENT" ? dailyLimit : dailyLimit - incidentReserve;
    if ((await agencyMailsSentToday()) >= allowed) {
      logger.warn("보고서 메일 하루 한도에 걸려 보내지 않음", { reportId: report.id, traceId, reportType: report.type });
      throw new DeliveryFailure("MAIL_QUOTA_EXCEEDED");
    }
    let pdf: { content: Uint8Array };
    try {
      pdf = await agencyPdf(report, row);
    } catch (error) {
      logger.warn("기관용 PDF를 만들거나 읽지 못함", { reportId: report.id, traceId, reason: error instanceof Error ? error.name : "UNKNOWN" });
      throw new DeliveryFailure("PDF_FAILED");
    }
    if (Math.ceil(pdf.content.byteLength / 3) * 4 > ATTACHMENT_MAX_BASE64_BYTES) throw new DeliveryFailure("ATTACHMENT_TOO_LARGE");
    // 보내는 주소는 줄에 고정된 값입니다. 고정된 값이 없는 줄(칸이 생기기 전의 기관 줄)은 이전과 같이 지금의 기관 주소를 씁니다.
    let to = row.recipientAddress?.trim() ?? "";
    if (to === "") {
      const [agency] = await db.select({ email: agencies.reportEmail }).from(agencies).where(eq(agencies.id, row.agencyId as string)).limit(1);
      to = agency?.email.trim() ?? "";
      if (to !== "") await db.update(reportDeliveries).set({ recipientAddress: to, updatedAt: new Date() }).where(eq(reportDeliveries.id, row.id));
    }
    if (!deps.mailer || to === "") throw new DeliveryFailure("MAIL_SEND_FAILED");
    const date = reportDateOf(report);
    const subject = `${report.isTest ? "[테스트] " : ""}${reportTitle(report)} ${date} (보고서 번호 ${report.id})`;
    try {
      await deps.mailer.send({
        to,
        subject,
        text: `${reportTitle(report)}\n날짜: ${date}\n보고서 번호: ${report.id}\n\n내용은 첨부 파일을 확인해 주세요.`,
        attachment: { filename: `report-${report.id}.pdf`, content: pdf.content, contentType: "application/pdf" },
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : "UNKNOWN";
      logger.warn("보고서 메일 발송 실패", { reportId: report.id, traceId, reason: name });
      throw new DeliveryFailure(SES_QUOTA_ERROR_NAMES.has(name) ? "MAIL_QUOTA_EXCEEDED" : "MAIL_SEND_FAILED");
    }
    await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(reportDeliveries)
        .set({ status: "DELIVERED", lastError: null, deliveredAt: new Date(), attemptCount: row.attemptCount + 1, updatedAt: new Date() })
        .where(and(eq(reportDeliveries.id, row.id), ne(reportDeliveries.status, "DELIVERED")))
        .returning({ id: reportDeliveries.id });
      if (updated) await audit(tx, row, "SUCCESS", traceId);
    });
  }

  return {
    async execute(message, context) {
      const { reportId } = ReportDeliverPayload.parse(message.payload);
      const [report] = await db.select().from(reports).where(eq(reports.id, reportId)).limit(1);
      // 승인한 보고서(와 그 뒤의 전달 상태)만 보냅니다. 다른 상태면 아무것도 보내지 않습니다.
      if (!report || !["APPROVED", "DELIVERED", "DELIVERY_FAILED"].includes(report.status)) {
        logger.warn("전달할 수 없는 보고서라 보내지 않음", { reportId, traceId: message.traceId });
        return null;
      }
      // 받는 사람은 첫 처리 때 한 번만 정합니다. 다시 받았을 때 그 사이 연결된 보호자를 더하지 않습니다.
      if (report.status === "APPROVED") {
        const [existing] = await db.select({ id: reportDeliveries.id }).from(reportDeliveries).where(eq(reportDeliveries.reportId, reportId)).limit(1);
        if (!existing) await createRows(report);
      }
      const pending = await db
        .select()
        .from(reportDeliveries)
        .where(and(eq(reportDeliveries.reportId, reportId), eq(reportDeliveries.status, "PENDING")));
      // 보호자를 먼저 보냅니다.
      pending.sort((a, b) => Number(a.audience === "AGENCY") - Number(b.audience === "AGENCY"));

      const failures: { row: DeliveryRow; reason: ReportDeliveryFailureReason }[] = [];
      for (const row of pending) {
        try {
          if (row.guardianUserId) await deliverGuardian(row, report.revision, row.guardianUserId, message.traceId);
          else await deliverAgency(report, row, message.traceId);
        } catch (error) {
          const reason = error instanceof DeliveryFailure ? error.reason : "PUSH_REQUEST_FAILED";
          failures.push({ row, reason });
        }
      }
      // 한도 초과는 같은 날 다시 받아도 또 걸리므로 바로 실패로 닫습니다. 다음 날 정기 작업이 다시 보냅니다.
      for (const failure of failures.filter((entry) => entry.reason === "MAIL_QUOTA_EXCEEDED")) {
        await markFailed(failure.row, failure.reason, message.traceId);
      }
      const retryable = failures.filter((entry) => entry.reason !== "MAIL_QUOTA_EXCEEDED");
      if (retryable.length > 0) {
        const isLast = (context?.receiveCount ?? 1) >= deps.maxAttempts;
        for (const failure of retryable) {
          if (isLast) await markFailed(failure.row, failure.reason, message.traceId);
          else
            await db
              .update(reportDeliveries)
              .set({ attemptCount: failure.row.attemptCount + 1, lastError: failure.reason, updatedAt: new Date() })
              .where(eq(reportDeliveries.id, failure.row.id));
        }
        if (!isLast) throw new Error("REPORT_DELIVERY_RETRY");
      }
      return reportId;
    },

    async commit(tx, _message, reportId) {
      if (!reportId) return;
      const rows = await tx.select({ status: reportDeliveries.status }).from(reportDeliveries).where(eq(reportDeliveries.reportId, reportId));
      // 받는 사람이 없으면 `APPROVED`에서 끝납니다.
      if (rows.length === 0 || rows.some((row) => row.status === "PENDING")) return;
      const status = rows.every((row) => row.status === "DELIVERED") ? "DELIVERED" : "DELIVERY_FAILED";
      await tx
        .update(reports)
        .set({ status, updatedAt: new Date() })
        .where(and(eq(reports.id, reportId), inArray(reports.status, ["APPROVED", "DELIVERY_FAILED"])));
    },

    async afterCommit(message) {
      const { reportId } = ReportDeliverPayload.parse(message.payload);
      const [failed] = await db
        .select({ reason: reportDeliveries.lastError })
        .from(reportDeliveries)
        .where(and(eq(reportDeliveries.reportId, reportId), eq(reportDeliveries.status, "DELIVERY_FAILED")))
        .limit(1);
      if (failed) {
        await deps.sendOpsAlert({
          kind: "REPORT_DELIVERY_FAILED",
          subjectId: reportId,
          messageType: "REPORT_DELIVER",
          reason: failed.reason ?? "UNKNOWN",
          discriminator: message.idempotencyKey.split(":").at(-1),
          traceId: message.traceId,
        });
      }
    },
  };
}
