import type { IncidentReportSupplement, ReportStatus, ReportType } from "@ai-care/contracts";
import { schema } from "@ai-care/shared/db";
import { findHandlingSource, incidentSupplementVisibleTo, supplementVisibleTo } from "@ai-care/shared/reports";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, asc, count, desc, eq, inArray, isNull, ne, sql, type SQL } from "drizzle-orm";

// 보고서 조회·승인이 읽고 쓰는 쿼리 (이슈 #141 중간발표 범위). 시각은 DB 시각(`now()`)으로 정합니다.

const { agencies, guardians, incidents, recipientAssignments, recipients, reportRevisions, reports, users, visitLogs } = schema;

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
  rejectedAt: Date | null;
  rejectionMissingItems: unknown;
}

export interface ReportListFilter {
  /** 담당자는 배정된 대상자만. 관리자는 `null`이고 `agencyId`가 있으면 그 기관만 */
  assignedUserId: string | null;
  agencyId?: string | null | undefined;
  date?: string | undefined;
  status?: ReportStatus[] | undefined;
  type?: ReportType | undefined;
  recipientId?: string | undefined;
  excludeTest: boolean;
  /**
   * 보완 요청 목록(`ST-070`): 반려됨과 반려 뒤 다시 만드는 중인 보고서. 일일 리포트는 생활지원사면 `supplementFor`에 자기 ID(사회복지사는 배정된 대상자 전체),
   * 사건 보고서는 `supplementActorId`가 그 사건을 조치한 담당자일 때만(#178).
   */
  supplement?: boolean | undefined;
  supplementFor?: string | undefined;
  supplementActorId?: string | undefined;
  /** 앞 쪽의 마지막 줄. 이 줄보다 뒤의 줄만 읽습니다. */
  after?: { hasAnomaly: boolean; createdAtText: string; id: string } | undefined;
  limit: number;
}

/** 목록과 "생성 중" 건수가 같이 쓰는 조건(상태 제외). */
function scopeConditions(filter: Omit<ReportListFilter, "status" | "after" | "limit">): SQL[] {
  const conditions: SQL[] = [];
  if (filter.assignedUserId !== null) {
    // 같은 사람이 같은 대상자에 배정 행이 둘이어도 한 줄만 나오도록 배정은 `EXISTS`로만 봅니다.
    conditions.push(
      sql`EXISTS (SELECT 1 FROM ${recipientAssignments} WHERE ${recipientAssignments.recipientId} = ${reports.recipientId} AND ${recipientAssignments.userId} = ${filter.assignedUserId})`,
    );
  }
  if (filter.agencyId) {
    conditions.push(sql`EXISTS (SELECT 1 FROM ${recipients} WHERE ${recipients.id} = ${reports.recipientId} AND ${recipients.agencyId} = ${filter.agencyId})`);
  }
  if (filter.date) conditions.push(eq(reports.reportDate, filter.date));
  if (filter.type) conditions.push(eq(reports.type, filter.type));
  if (filter.recipientId) conditions.push(eq(reports.recipientId, filter.recipientId));
  if (filter.excludeTest) conditions.push(eq(reports.isTest, false));
  return conditions;
}

export async function countGenerating(db: DbExecutor, filter: Omit<ReportListFilter, "status" | "after" | "limit">): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(reports)
    .where(and(eq(reports.status, "GENERATING"), ...scopeConditions(filter)));
  return row?.value ?? 0;
}

/**
 * 보고서를 이상 소견 → 만든 시각 최신 → ID 순으로 `limit`건 읽습니다. 상태를 고르지 않으면 `GENERATING`은 뺍니다(건수로만 보여 줌, F-RPT-04 1번).
 */
export async function listReports(db: DbExecutor, filter: ReportListFilter): Promise<ReportListRow[]> {
  const conditions = scopeConditions(filter);
  if (filter.supplement) {
    conditions.push(sql`(${reports.status} = 'REJECTED' or (${reports.status} = 'GENERATING' and ${reports.rejectedAt} is not null))`);
    const daily = filter.supplementFor ? sql`(${reports.type} = 'DAILY' and ${supplementVisibleTo(filter.supplementFor)})` : sql`${reports.type} = 'DAILY'`;
    conditions.push(filter.supplementActorId ? sql`(${daily} or ${incidentSupplementVisibleTo(filter.supplementActorId)})` : daily);
  }
  if (filter.status) conditions.push(inArray(reports.status, filter.status));
  else if (!filter.supplement) conditions.push(ne(reports.status, "GENERATING"));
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
      rejectedAt: reports.rejectedAt,
      rejectionMissingItems: reports.rejectionMissingItems,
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

/** 보고서의 종류·대상자·날짜만 읽습니다(잠그지 않음). 승인 전에 (대상자, 날짜) 잠금을 먼저 잡을 때 씁니다. 세 값은 만든 뒤 바뀌지 않습니다. */
export async function findReportKey(tx: DbExecutor, reportId: string): Promise<{ type: ReportType; recipientId: string; reportDate: string | null } | undefined> {
  const [row] = await tx
    .select({ type: reports.type, recipientId: reports.recipientId, reportDate: reports.reportDate })
    .from(reports)
    .where(eq(reports.id, reportId))
    .limit(1);
  return row;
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
 * 승인 시각은 DB 시각입니다. 같은 문장에서 그 대상자의 기관 수신 주소를 `approved_agency_email`로 고정합니다(F-RPT-08, #896).
 * 기관 전달은 이 값으로만 가므로 승인 뒤에 기관 정보나 대상자의 소속 기관이 바뀌어도 이미 승인한 보고서의 주소는 그대로입니다.
 * 주소가 비어 있으면 NULL(기관 전달 없음)입니다.
 */
export async function approveReport(tx: DbExecutor, input: { reportId: string; reviewerId: string }): Promise<{ approvedAt: Date } | null> {
  const [row] = await tx
    .update(reports)
    .set({
      status: "APPROVED",
      reviewedBy: input.reviewerId,
      approvedAt: sql`now()`,
      approvedAgencyEmail: sql`(
        SELECT nullif(btrim(${agencies.reportEmail}), '')
        FROM ${recipients} INNER JOIN ${agencies} ON ${agencies.id} = ${recipients.agencyId}
        WHERE ${recipients.id} = ${reports.recipientId}
      )`,
    })
    .where(and(eq(reports.id, input.reportId), eq(reports.status, "PENDING_REVIEW")))
    .returning({ approvedAt: reports.approvedAt });
  return row?.approvedAt ? { approvedAt: row.approvedAt } : null;
}

/** 그 날짜의 확인 완료 안부확인 원 기록(일일 리포트 생성이 읽는 것과 같은 조건). */
export async function listEvidenceVisitLogs(db: DbExecutor, recipientId: string, date: string) {
  return db
    .select({
      visitLogId: visitLogs.id,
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
      careWorkerName: users.name,
    })
    .from(visitLogs)
    .innerJoin(users, eq(users.id, visitLogs.careWorkerId))
    .where(and(eq(visitLogs.recipientId, recipientId), eq(visitLogs.visitDate, date), eq(visitLogs.status, "CONFIRMED"), isNull(visitLogs.supersededById)))
    .orderBy(asc(visitLogs.startTime), asc(visitLogs.createdAt));
}

/** 고친 내용을 저장합니다. 버전·상태가 그대로일 때만 바꾸고 미리 보기 확인은 둘 다 되돌립니다. */
export async function updateContent(tx: DbExecutor, input: { reportId: string; version: number; content: unknown }): Promise<boolean> {
  const rows = await tx
    .update(reports)
    .set({ content: input.content, version: input.version + 1, isAgencyPreviewChecked: false, isGuardianPreviewChecked: false })
    .where(and(eq(reports.id, input.reportId), eq(reports.status, "PENDING_REVIEW"), eq(reports.version, input.version)))
    .returning({ id: reports.id });
  return rows.length === 1;
}

/** 그 판의 AI 초안. 없으면(AI 생성 실패 등) null */
export async function findAiDraft(tx: DbExecutor, reportId: string, revision: number): Promise<unknown> {
  const [row] = await tx
    .select({ aiDraft: reportRevisions.aiDraft })
    .from(reportRevisions)
    .where(and(eq(reportRevisions.reportId, reportId), eq(reportRevisions.revision, revision), sql`${reportRevisions.aiDraft} IS NOT NULL`))
    .orderBy(asc(reportRevisions.createdAt))
    .limit(1);
  return row?.aiDraft ?? null;
}

export async function insertEditRevision(
  tx: DbExecutor,
  input: { reportId: string; revision: number; content: unknown; aiDraft: unknown; edits: unknown; createdBy: string },
): Promise<void> {
  await tx.insert(reportRevisions).values({ ...input, reason: "EDITED" });
}

export async function listRevisions(db: DbExecutor, reportId: string) {
  return db
    .select({
      id: reportRevisions.id,
      revision: reportRevisions.revision,
      reason: reportRevisions.reason,
      edits: reportRevisions.edits,
      createdBy: reportRevisions.createdBy,
      createdByName: users.name,
      createdAt: reportRevisions.createdAt,
    })
    .from(reportRevisions)
    .leftJoin(users, eq(users.id, reportRevisions.createdBy))
    .where(eq(reportRevisions.reportId, reportId))
    .orderBy(desc(reportRevisions.revision), desc(reportRevisions.createdAt));
}

/** 전달본에 싣는 기관 정보, 받는 곳(기관 이메일, 연결된 보호자 수) */
export async function findDeliveryTargets(db: DbExecutor, recipientId: string) {
  const [agency] = await db
    .select({ name: agencies.name, phone: agencies.phone, email: agencies.reportEmail })
    .from(recipients)
    .innerJoin(agencies, eq(agencies.id, recipients.agencyId))
    .where(eq(recipients.id, recipientId))
    .limit(1);
  const [linked] = await db
    .select({ value: count() })
    .from(guardians)
    .where(and(eq(guardians.recipientId, recipientId), isNull(guardians.unlinkedAt)));
  return { agency, guardianCount: linked?.value ?? 0 };
}

export { findHandlingSource };

export async function findUserName(db: DbExecutor, userId: string): Promise<string | null> {
  const [row] = await db.select({ name: users.name }).from(users).where(eq(users.id, userId)).limit(1);
  return row?.name ?? null;
}

export async function markPreviewChecked(tx: DbExecutor, reportId: string, audience: "AGENCY" | "GUARDIAN"): Promise<void> {
  await tx
    .update(reports)
    .set(audience === "AGENCY" ? { isAgencyPreviewChecked: true } : { isGuardianPreviewChecked: true })
    .where(and(eq(reports.id, reportId), eq(reports.status, "PENDING_REVIEW")));
}

export async function findRecipientAgencyId(db: DbExecutor, recipientId: string): Promise<string | null> {
  const [row] = await db.select({ agencyId: recipients.agencyId }).from(recipients).where(eq(recipients.id, recipientId)).limit(1);
  return row?.agencyId ?? null;
}

/**
 * `PENDING_REVIEW` → `REJECTED` 조건부 업데이트(F-RPT-06 1번). 반려 사유와 검토자를 남기고 앞선 누락 항목은 비웁니다. 바뀐 행이 없으면 null.
 */
export async function rejectReport(tx: DbExecutor, input: { reportId: string; reviewerId: string; reason: string }): Promise<{ rejectedAt: Date } | null> {
  const [row] = await tx
    .update(reports)
    .set({
      status: "REJECTED",
      reviewedBy: input.reviewerId,
      rejectedAt: sql`now()`,
      rejectionReason: input.reason,
      rejectionMissingItems: null,
      version: sql`${reports.version} + 1`,
    })
    .where(and(eq(reports.id, input.reportId), eq(reports.status, "PENDING_REVIEW")))
    .returning({ rejectedAt: reports.rejectedAt });
  return row?.rejectedAt ? { rejectedAt: row.rejectedAt } : null;
}

/** 반려한 판을 이력으로 남깁니다. 사유는 `edits`의 한 줄로 담아 다음 반려가 `reports`를 덮어도 남게 합니다. */
export async function insertRejectionRevision(
  tx: DbExecutor,
  input: { reportId: string; revision: number; content: unknown; reason: string; createdBy: string },
): Promise<void> {
  await tx.insert(reportRevisions).values({
    reportId: input.reportId,
    revision: input.revision,
    content: input.content,
    aiDraft: null,
    edits: [{ path: "rejection.reason", before: null, after: input.reason }],
    reason: "REJECTED",
    createdBy: input.createdBy,
  });
}

/**
 * "다시 생성"(F-RPT-10) 직전의 본문을 그 판의 이력으로 남깁니다. 사회복지사가 고친 내용도 이 줄에 남고 새 판에는 가져가지 않습니다.
 */
export async function insertRegenerationRevision(tx: DbExecutor, input: { reportId: string; revision: number; content: unknown; createdBy: string }): Promise<void> {
  await tx.insert(reportRevisions).values({ ...input, aiDraft: null, edits: null, reason: "REGENERATED" });
}

/** 사건 보고서를 다시 만들 수 있는지 볼 사건 값. 없으면 undefined */
export async function findIncidentForReport(tx: DbExecutor, incidentId: string) {
  const [row] = await tx
    .select({ type: incidents.type, status: incidents.status, closeMethod: incidents.closeMethod, recheckStartedAt: incidents.recheckStartedAt, escalatedAt: incidents.escalatedAt })
    .from(incidents)
    .where(eq(incidents.id, incidentId))
    .limit(1);
  return row;
}

/**
 * `REJECTED` → `GENERATING`(F-RPT-06 5번, 보완 완료)이나 `PENDING_REVIEW` → `GENERATING`(F-RPT-10, 다시 생성) 조건부 업데이트.
 * 판 번호를 올리고 본문을 비워 생성 처리기가 새 판을 채우게 합니다. 이전 본문은 `report_revisions`에 남아 있습니다. 바뀐 행이 없으면 null.
 */
/** `supplement`(사건 보고서 보완 입력 칸, #178)를 주면 함께 저장합니다. 주지 않으면 지난 값을 그대로 둡니다(다시 생성에도 담당자 입력이 남음). */
export async function restartGeneration(
  tx: DbExecutor,
  reportId: string,
  from: "REJECTED" | "PENDING_REVIEW",
  supplement?: IncidentReportSupplement,
): Promise<{ revision: number } | null> {
  const [row] = await tx
    .update(reports)
    .set({
      status: "GENERATING",
      revision: sql`${reports.revision} + 1`,
      version: sql`${reports.version} + 1`,
      content: null,
      aiStatus: null,
      isInputChanged: false,
      isAgencyPreviewChecked: false,
      isGuardianPreviewChecked: false,
      ...(supplement ? { supplement } : {}),
    })
    .where(and(eq(reports.id, reportId), eq(reports.status, from)))
    .returning({ revision: reports.revision });
  return row ?? null;
}
