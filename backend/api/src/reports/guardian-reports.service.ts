import {
  DailyReportContent,
  IncidentReportContent,
  type GuardianReportDetail,
  type GuardianReportListItem,
  type ReportListQuery,
  type ReportType,
} from "@ai-care/contracts";
import { appErrorOf, createAuditLog, decodeCursor, encodeCursor, includeTestRecords, notFound, type Logger } from "@ai-care/shared";
import { createAuditStore, schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { decideIncidentHandling, toGuardianDailyCopy, toGuardianIncidentCopy, type DeliveryAgency } from "@ai-care/shared/reports";
import { and, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { assertRecipientAccess } from "../auth/assignment.js";
import type { ReportActor, ReportsDeps } from "./reports.service.js";
import * as repo from "./reports.repository.js";

// 보호자의 보고서 열람 (명세 04 F-RPT-09, 이슈 #145). 연결이 유지된 대상자의 보고서 가운데 본인에게 전달(`DELIVERED`)된 것만 보입니다.
// 응답은 F-RPT-07 허용 목록으로 만든 보호자용 전달본뿐이고, 원본·기관용 값은 싣지 않습니다. 감사 로그에는 이름·본문을 넣지 않습니다.

const { guardians, incidents, recipients, reportDeliveries, reports } = schema;

const CursorPayload = z.object({ d: z.iso.date(), i: z.uuid() });

/** 일일 리포트는 대상 날짜, 사건 보고서는 감지한 날짜(KST). 목록의 정렬 기준입니다. */
const listDate = sql<string>`coalesce(${reports.reportDate}, (${incidents.detectedAt} AT TIME ZONE 'Asia/Seoul')::date, (${reports.approvedAt} AT TIME ZONE 'Asia/Seoul')::date)`;

interface DeliveredFilter {
  userId: string;
  reportId?: string | undefined;
  recipientId?: string | undefined;
  type?: ReportType | undefined;
  date?: string | undefined;
  excludeTest?: boolean | undefined;
  after?: { date: string; id: string } | undefined;
  limit: number;
}

/**
 * "이 보호자에게 전달된 전달본"의 조건. `report_deliveries`와 `reports`를 함께 둔 질의에 씁니다.
 * 챗봇 검색(#166)도 이 함수를 써서 화면보다 넓게 보지 않습니다.
 */
export function deliveredToGuardian(guardianUserId: string): SQL[] {
  return [
    eq(reportDeliveries.guardianUserId, guardianUserId),
    eq(reportDeliveries.audience, "GUARDIAN"),
    eq(reportDeliveries.status, "DELIVERED"),
    inArray(reports.status, ["APPROVED", "DELIVERED", "DELIVERY_FAILED"]),
    sql`EXISTS (SELECT 1 FROM ${guardians} WHERE ${guardians.recipientId} = ${reports.recipientId} AND ${guardians.userId} = ${guardianUserId} AND ${isNull(guardians.unlinkedAt)})`,
  ];
}

/** 이 보호자에게 전달된 보고서. 연결이 끊긴 대상자의 것은 빠집니다. */
function selectDelivered(db: DbExecutor, filter: DeliveredFilter) {
  const conditions: SQL[] = deliveredToGuardian(filter.userId);
  if (filter.reportId) conditions.push(eq(reports.id, filter.reportId));
  if (filter.recipientId) conditions.push(eq(reports.recipientId, filter.recipientId));
  if (filter.type) conditions.push(eq(reports.type, filter.type));
  if (filter.date) conditions.push(sql`${listDate} = ${filter.date}::date`);
  if (filter.excludeTest) conditions.push(eq(reports.isTest, false));
  if (filter.after) conditions.push(sql`(${listDate}, ${reports.id}) < (${filter.after.date}::date, ${filter.after.id}::uuid)`);
  return db
    .select({
      id: reports.id,
      type: reports.type,
      date: sql<string>`${listDate}::text`,
      recipientId: reports.recipientId,
      recipientName: recipients.name,
      isTest: reports.isTest,
      content: reports.content,
      incidentId: reports.incidentId,
      deliveryId: reportDeliveries.id,
      readAt: reportDeliveries.readAt,
    })
    .from(reportDeliveries)
    .innerJoin(reports, eq(reports.id, reportDeliveries.reportId))
    .innerJoin(recipients, eq(recipients.id, reports.recipientId))
    .leftJoin(incidents, eq(incidents.id, reports.incidentId))
    .where(and(...conditions))
    .orderBy(sql`${listDate} DESC`, desc(reports.id))
    .limit(filter.limit);
}

type DeliveredRow = Awaited<ReturnType<typeof selectDelivered>>[number];

/** 보호자용 전달본. 본문이 형식에 맞지 않으면 `null` */
function copyOf(row: DeliveredRow, agency: DeliveryAgency, handling: Parameters<typeof toGuardianIncidentCopy>[2]) {
  if (row.type === "DAILY") {
    const parsed = DailyReportContent.safeParse(row.content);
    return parsed.success
      ? { type: "DAILY" as const, copy: toGuardianDailyCopy(parsed.data, { date: row.date, recipientName: row.recipientName }, agency).copy }
      : null;
  }
  const parsed = IncidentReportContent.safeParse(row.content);
  return parsed.success ? { type: "INCIDENT" as const, copy: toGuardianIncidentCopy(parsed.data, agency, handling).copy } : null;
}

export function createGuardianReportsService(deps: ReportsDeps & { logger: Logger }) {
  const { db, logger } = deps;

  return {
    /** `GET /reports`(보호자) — 날짜 최신 순. 보완 요청 목록은 보호자에게 열지 않습니다. */
    async list(actor: ReportActor, query: ReportListQuery, traceId: string): Promise<{ items: GuardianReportListItem[]; nextCursor: string | null }> {
      if (query.supplement) throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      if (query.recipientId) await assertRecipientAccess(db, actor, query.recipientId);
      const after = query.cursor ? decodeCursor(query.cursor, CursorPayload) : null;
      const rows = await selectDelivered(db, {
        userId: actor.userId,
        recipientId: query.recipientId,
        type: query.type,
        date: query.date,
        excludeTest: !includeTestRecords(query.isTest, "list"),
        after: after ? { date: after.d, id: after.i } : undefined,
        limit: query.limit + 1,
      });
      const page = rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((row) => {
          const built = copyOf(row, { name: "", phone: null }, null);
          if (!built) logger.warn("보고서 본문이 형식에 맞지 않아 요약을 비움", { traceId, reportId: row.id });
          return {
            id: row.id,
            type: row.type,
            date: row.date,
            summaryLine: built?.copy.summaryLine ?? "",
            recipient: { id: row.recipientId, name: row.recipientName },
            isTest: row.isTest,
            isNew: row.readAt === null,
          };
        }),
        nextCursor: rows.length > query.limit && last ? encodeCursor({ d: last.date, i: last.id }) : null,
      };
    },

    /**
     * `GET /reports/{reportId}`(보호자) — 없는 보고서는 404, 연결되지 않은 대상자는 403 `RECIPIENT_NOT_ASSIGNED`, 본인에게 전달되지 않은 것은 404.
     * 처음 열람 시각(DB 시각)과 열람 감사 로그를 한 트랜잭션으로 남기고, 남기지 못하면 응답하지 않습니다.
     */
    async detail(actor: ReportActor, reportId: string, traceId: string): Promise<GuardianReportDetail> {
      const report = await repo.findReport(db, reportId);
      if (!report) throw notFound();
      await assertRecipientAccess(db, actor, report.recipientId);
      const [row] = await selectDelivered(db, { userId: actor.userId, reportId, limit: 1 });
      if (!row) throw notFound();
      const { agency } = await repo.findDeliveryTargets(db, row.recipientId);
      const source = row.type === "INCIDENT" && row.incidentId ? await repo.findHandlingSource(db, row.incidentId) : null;
      const built = agency ? copyOf(row, { name: agency.name, phone: agency.phone }, source ? decideIncidentHandling(source) : null) : null;
      if (!built) throw appErrorOf("REPORT_STATUS_CONFLICT", { status: report.status });

      await db.transaction(async (tx) => {
        await tx
          .update(reportDeliveries)
          .set({ readAt: sql`now()`, updatedAt: new Date() })
          .where(and(eq(reportDeliveries.id, row.deliveryId), isNull(reportDeliveries.readAt)));
        await createAuditLog({ store: createAuditStore(tx) }).record({
          action: "REPORT_VIEWED",
          actor: { type: "USER", id: actor.userId },
          targetId: row.id,
          result: "SUCCESS",
          detail: { reportType: report.type, status: report.status, view: "GUARDIAN_COPY" },
          traceId,
        });
      });
      return {
        id: row.id,
        date: row.date,
        isTest: row.isTest,
        recipient: { id: row.recipientId, name: row.recipientName },
        ...built,
      } as GuardianReportDetail;
    },
  };
}
