import type { ReportStatus, ReportType } from "@ai-care/contracts";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";

// 보고서 조회·승인이 읽고 쓰는 쿼리 (이슈 #141 중간발표 범위). 시각은 DB 시각(`now()`)으로 정합니다.

const { incidents, recipientAssignments, recipients, reports } = schema;

export type ReportRow = typeof reports.$inferSelect;

/** 목록 한 줄. 본문(`content`)은 읽지 않습니다. */
export interface ReportListRow {
  id: string;
  type: ReportType;
  status: ReportStatus;
  reportDate: string | null;
  incidentId: string | null;
  recipientId: string;
  recipientName: string;
  isTest: boolean;
  hasAnomaly: boolean;
  aiStatus: "OK" | "FAILED" | null;
  isInputChanged: boolean;
  createdAt: Date;
  /** 커서용. 마이크로초까지 그대로 담은 DB의 문자열(JS 시각은 밀리초라 줄을 건너뛸 수 있음) */
  createdAtText: string;
  approvedAt: Date | null;
}

export interface ReportListFilter {
  userId: string;
  status?: ReportStatus[] | undefined;
  type?: ReportType | undefined;
  recipientId?: string | undefined;
  excludeTest: boolean;
  /** 앞 쪽의 마지막 줄. 이 줄보다 뒤의 줄만 읽습니다. */
  after?: { hasAnomaly: boolean; createdAtText: string; id: string } | undefined;
  limit: number;
}

/**
 * 호출한 사람에게 배정된 대상자의 보고서를 이상 소견 → 만든 시각 최신 → ID 순으로 `limit`건 읽습니다.
 * 같은 사람이 같은 대상자에 배정 행이 둘이어도 한 줄만 나오도록 배정은 `EXISTS`로만 봅니다.
 */
export async function listReports(db: DbExecutor, filter: ReportListFilter): Promise<ReportListRow[]> {
  const conditions: SQL[] = [
    sql`EXISTS (SELECT 1 FROM ${recipientAssignments} WHERE ${recipientAssignments.recipientId} = ${reports.recipientId} AND ${recipientAssignments.userId} = ${filter.userId})`,
  ];
  if (filter.status) conditions.push(inArray(reports.status, filter.status));
  if (filter.type) conditions.push(eq(reports.type, filter.type));
  if (filter.recipientId) conditions.push(eq(reports.recipientId, filter.recipientId));
  if (filter.excludeTest) conditions.push(eq(reports.isTest, false));
  if (filter.after) {
    // 정렬이 모두 내림차순이라 행 비교 하나로 "이 줄보다 뒤"를 고릅니다.
    conditions.push(
      sql`(${reports.hasAnomaly}::int, ${reports.createdAt}, ${reports.id}) < (${filter.after.hasAnomaly ? 1 : 0}::int, ${filter.after.createdAtText}::timestamptz, ${filter.after.id}::uuid)`,
    );
  }
  return db
    .select({
      id: reports.id,
      type: reports.type,
      status: reports.status,
      reportDate: reports.reportDate,
      incidentId: reports.incidentId,
      recipientId: reports.recipientId,
      recipientName: recipients.name,
      isTest: reports.isTest,
      hasAnomaly: reports.hasAnomaly,
      aiStatus: reports.aiStatus,
      isInputChanged: reports.isInputChanged,
      createdAt: reports.createdAt,
      createdAtText: sql<string>`${reports.createdAt}::text`,
      approvedAt: reports.approvedAt,
    })
    .from(reports)
    .innerJoin(recipients, eq(recipients.id, reports.recipientId))
    .where(and(...conditions))
    .orderBy(desc(reports.hasAnomaly), desc(reports.createdAt), desc(reports.id))
    .limit(filter.limit);
}

export interface ReportDetailRow extends ReportRow {
  recipientName: string;
}

export async function findReport(db: DbExecutor, reportId: string): Promise<ReportDetailRow | undefined> {
  const [row] = await db
    .select({ report: reports, recipientName: recipients.name })
    .from(reports)
    .innerJoin(recipients, eq(recipients.id, reports.recipientId))
    .where(eq(reports.id, reportId))
    .limit(1);
  return row ? { ...row.report, recipientName: row.recipientName } : undefined;
}

/** 승인할 보고서 행을 잠그고 읽습니다. 같은 보고서를 동시에 승인하면 두 번째는 첫 트랜잭션이 끝날 때까지 기다립니다. */
export async function lockReport(tx: DbExecutor, reportId: string): Promise<ReportRow | undefined> {
  const [row] = await tx.select().from(reports).where(eq(reports.id, reportId)).for("update").limit(1);
  return row;
}

/** 사건 보고서의 결과 분류. 분류 전이면 null */
export async function findIncidentOutcome(tx: DbExecutor, incidentId: string): Promise<string | null> {
  const [row] = await tx.select({ outcome: incidents.outcome }).from(incidents).where(eq(incidents.id, incidentId)).limit(1);
  return row?.outcome ?? null;
}

/**
 * `PENDING_REVIEW` → `APPROVED` 조건부 업데이트. 바뀐 행이 없으면 null입니다(`updated_at`은 조건으로 쓰지 않음).
 * 승인 시각은 DB 시각입니다.
 */
export async function approveReport(tx: DbExecutor, input: { reportId: string; reviewerId: string }): Promise<{ approvedAt: Date } | null> {
  const [row] = await tx
    .update(reports)
    .set({ status: "APPROVED", reviewedBy: input.reviewerId, approvedAt: sql`now()` })
    .where(and(eq(reports.id, input.reportId), eq(reports.status, "PENDING_REVIEW")))
    .returning({ approvedAt: reports.approvedAt });
  return row?.approvedAt ? { approvedAt: row.approvedAt } : null;
}
