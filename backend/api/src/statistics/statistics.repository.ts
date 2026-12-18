import type { IncidentOutcome, IncidentStatus, IncidentType } from "@ai-care/contracts";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, eq, gte, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { StatisticsIncidentRow, StatisticsReportRow } from "./statistics.aggregate.js";

// 통계가 읽는 쿼리 (이슈 #190). 새 칼럼 없이 기존 발송·열람·조치 시각만 읽습니다. 개인정보 칼럼은 고르지 않습니다.

const { incidentActions, incidentEvents, incidents, notificationEvents, notifications, recipientAssignments, reports } = schema;

/**
 * 호출한 사회복지사에게 배정된 대상자의 사건 가운데 `[from, to)`에 감지한 것. 테스트 사건(`is_test`)과 모의 낙상 사건은 뺍니다.
 * 응답 시간 재료(첫 열람·첫 조치·이어 간 사건 여부)는 사건마다 한 번에 읽습니다.
 */
export async function listScopedIncidents(db: DbExecutor, userId: string, from: Date, to: Date): Promise<(StatisticsIncidentRow & { id: string })[]> {
  const rows = await db
    .select({
      id: incidents.id,
      type: incidents.type,
      status: incidents.status,
      outcome: incidents.outcome,
      escalatedAt: incidents.escalatedAt,
      currentStep: incidents.currentStep,
      closeMethod: incidents.closeMethod,
      sentAt: incidents.step1NotifiedAt,
      firstReadAt: sql<Date | null>`(
        SELECT min(${notificationEvents.occurredAt}) FROM ${notificationEvents}
        INNER JOIN ${notifications} ON ${notifications.id} = ${notificationEvents.notificationId}
        WHERE ${notifications.incidentId} = ${incidents.id} AND ${notifications.step} IS NOT NULL AND ${notificationEvents.status} = 'READ')`.mapWith(
        (value) => (value === null ? null : new Date(value as string)),
      ),
      firstActionAt: sql<Date | null>`(SELECT min(${incidentActions.actedAt}) FROM ${incidentActions} WHERE ${incidentActions.incidentId} = ${incidents.id})`.mapWith(
        (value) => (value === null ? null : new Date(value as string)),
      ),
      isResumed: sql<boolean>`EXISTS (SELECT 1 FROM ${incidentEvents} WHERE ${incidentEvents.incidentId} = ${incidents.id} AND ${incidentEvents.kind} = 'RESUMED')`,
    })
    .from(incidents)
    .innerJoin(recipientAssignments, and(eq(recipientAssignments.recipientId, incidents.recipientId), eq(recipientAssignments.userId, userId)))
    .where(and(gte(incidents.detectedAt, from), lt(incidents.detectedAt, to), eq(incidents.isTest, false), isNull(incidents.mockFallScenario)));
  return rows.map((row) => ({
    ...row,
    type: row.type as IncidentType,
    status: row.status as IncidentStatus,
    outcome: row.outcome as IncidentOutcome | null,
    isResumed: row.isResumed === true,
  }));
}

/** 범위 안 사건의 승인된 사건 보고서(생성 → 승인 시간). 테스트 보고서는 뺍니다. */
export async function listApprovedIncidentReports(db: DbExecutor, incidentIds: string[]): Promise<StatisticsReportRow[]> {
  if (incidentIds.length === 0) return [];
  const rows = await db
    .select({ createdAt: reports.createdAt, approvedAt: reports.approvedAt })
    .from(reports)
    .where(and(inArray(reports.incidentId, incidentIds), eq(reports.type, "INCIDENT"), eq(reports.isTest, false), isNotNull(reports.approvedAt)));
  return rows.flatMap((row) => (row.approvedAt ? [{ createdAt: row.createdAt, approvedAt: row.approvedAt }] : []));
}
