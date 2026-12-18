import type { VisitLogSource, VisitLogStatus } from "@ai-care/contracts";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, desc, eq, gte, inArray, isNull, lte, ne, sql, type SQL } from "drizzle-orm";

// 안부확인 기록 DB 접근 (이슈 #114). 로직 없이 SQL만 둡니다.

const { documents, recipientAssignments, recipients, reports, visitLogs } = schema;

export type VisitLogRow = typeof visitLogs.$inferSelect;
export type VisitLogInsert = typeof visitLogs.$inferInsert;
export type VisitLogSet = Partial<VisitLogInsert>;

/** 일일 리포트가 "승인된" 상태. 승인 뒤 전달·전달 실패도 승인된 것으로 봅니다(명세 1장 4-3). */
const APPROVED_REPORT_STATUSES = ["APPROVED", "DELIVERED", "DELIVERY_FAILED"] as const;

export async function findVisitLog(db: DbExecutor, visitLogId: string): Promise<VisitLogRow | undefined> {
  const [row] = await db.select().from(visitLogs).where(eq(visitLogs.id, visitLogId)).limit(1);
  return row;
}

/** DB 시각 기준 한국 날짜(`YYYY-MM-DD`). 기기 시각을 믿지 않습니다. */
export async function todayKst(db: DbExecutor): Promise<string> {
  const result = await db.execute<{ today: string }>(sql`SELECT to_char((now() AT TIME ZONE 'Asia/Seoul')::date, 'YYYY-MM-DD') AS today`);
  return result.rows[0]!.today;
}

/**
 * 같은 대상자·같은 날짜의 확정 기록 판정을 한 줄로 세웁니다(트랜잭션 안에서만). 동시에 두 기록을 저장해 중복 검사를 함께 빠져나가는 것을 막습니다.
 * 일일 리포트 승인도 같은 잠금을 잡아, 승인과 그 날짜 기록 변경이 겹치지 않게 합니다(#895).
 * 표에 유일 제약을 두지 않는 까닭은 "둘 다 유지"(`KEEP_BOTH`)로 같은 날 확정 기록이 둘 이상일 수 있기 때문입니다.
 */
export async function lockRecipientDate(tx: DbExecutor, recipientId: string, visitDate: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`visit_logs:${recipientId}:${visitDate}`}))`);
}

/** 그 날짜의 가장 최근 확정 기록(409가 알려 주는 기존 기록). `excludeId`는 확인 완료 중인 자기 자신입니다. */
export async function findLatestConfirmed(db: DbExecutor, recipientId: string, visitDate: string): Promise<VisitLogRow | undefined> {
  const [row] = await db
    .select()
    .from(visitLogs)
    .where(and(eq(visitLogs.recipientId, recipientId), eq(visitLogs.visitDate, visitDate), eq(visitLogs.status, "CONFIRMED")))
    .orderBy(desc(visitLogs.confirmedAt), desc(visitLogs.createdAt))
    .limit(1);
  return row;
}

export async function insertVisitLog(db: DbExecutor, values: VisitLogInsert): Promise<VisitLogRow> {
  const [row] = await db.insert(visitLogs).values(values).returning();
  return row!;
}

/** 현재 상태가 `fromStatus`일 때만 바꿉니다(조건부 업데이트). 바뀐 행을 돌려주고, 없으면 `undefined`입니다. */
export async function updateVisitLogIfStatus(
  db: DbExecutor,
  visitLogId: string,
  fromStatus: VisitLogRow["status"],
  set: VisitLogSet,
): Promise<VisitLogRow | undefined> {
  const [row] = await db
    .update(visitLogs)
    .set({ ...set, updatedAt: new Date() })
    .where(and(eq(visitLogs.id, visitLogId), eq(visitLogs.status, fromStatus)))
    .returning();
  return row;
}

/** 그 날짜의 일일 리포트가 승인됐는지. 승인 뒤에는 작성자도 기록을 고치거나 취소하지 못합니다(F-VLOG-02 6·7번). */
export async function isDailyReportApproved(db: DbExecutor, recipientId: string, visitDate: string): Promise<boolean> {
  const [row] = await db
    .select({ id: reports.id })
    .from(reports)
    .where(
      and(
        eq(reports.type, "DAILY"),
        eq(reports.recipientId, recipientId),
        eq(reports.reportDate, visitDate),
        inArray(reports.status, [...APPROVED_REPORT_STATUSES]),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * 그 날짜 일일 리포트가 만드는 중·검토 대기면 "입력이 바뀜"을 켭니다. 기록을 바꾸는 트랜잭션 안에서 부릅니다(#895).
 * 트랜잭션이 끝난 뒤의 "기록 변경" 자리도 같은 표시를 켜지만, 그 사이에 승인이 끼어들면 표시 없이 승인될 수 있어 여기서 먼저 켭니다.
 */
export async function markDailyReportInputChanged(tx: DbExecutor, recipientId: string, visitDate: string): Promise<void> {
  await tx
    .update(reports)
    .set({ isInputChanged: true })
    .where(
      and(
        eq(reports.type, "DAILY"),
        eq(reports.recipientId, recipientId),
        eq(reports.reportDate, visitDate),
        inArray(reports.status, ["GENERATING", "PENDING_REVIEW"]),
      ),
    );
}

/** 주소 확인 "아니오"로 저장하면 "주소 확인 필요" 표시를 채웁니다. 이미 표시돼 있으면 처음 시각을 둡니다(비우는 것은 #90 `PATCH /recipients`). */
export async function markAddressCheckRequired(db: DbExecutor, recipientId: string): Promise<void> {
  await db
    .update(recipients)
    .set({ addressCheckRequiredAt: new Date(), updatedAt: new Date() })
    .where(and(eq(recipients.id, recipientId), isNull(recipients.addressCheckRequiredAt)));
}

/** 목록 한 줄. 메모·수치 칸은 읽지 않습니다(목록에 필요 없고, 관리자 응답에도 새지 않게). */
export interface VisitLogListRow {
  id: string;
  recipientId: string;
  recipientName: string;
  careWorkerId: string;
  status: VisitLogStatus;
  source: VisitLogSource;
  documentId: string | null;
  visitDate: string;
  startTime: string | null;
  endTime: string | null;
  serviceType: string | null;
  health: string | null;
  mealStatus: string | null;
  medication: string | null;
  emotion: string | null;
  confirmedAt: Date | null;
  createdAt: Date;
  /** 커서용. 마이크로초까지 그대로 담은 DB의 문자열 */
  createdAtText: string;
}

export interface VisitLogListFilter {
  /** 관리자는 `undefined`(모든 대상자). 담당자는 이 사용자에게 배정된 대상자만 읽습니다. */
  assignedTo?: string | undefined;
  status?: VisitLogStatus | undefined;
  source?: VisitLogSource | undefined;
  recipientId?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  /** 앞 쪽의 마지막 줄. 이 줄보다 뒤의 줄만 읽습니다. */
  after?: { isDraft: boolean; visitDate: string; createdAtText: string; id: string } | undefined;
  limit: number;
}

/**
 * 확인 전(`DRAFT`)이 위, 그 안에서 방문일 최신 → 만든 시각 최신 → ID 순으로 `limit`건 읽습니다.
 * 상태를 정하지 않으면 취소됨(`CANCELLED`)만 뺍니다. 배정은 `EXISTS`로만 봐서 배정 행이 둘이어도 한 줄입니다.
 */
export async function listVisitLogs(db: DbExecutor, filter: VisitLogListFilter): Promise<VisitLogListRow[]> {
  const isDraft = sql`(${visitLogs.status} = 'DRAFT')::int`;
  const conditions: SQL[] = [filter.status ? eq(visitLogs.status, filter.status) : ne(visitLogs.status, "CANCELLED")];
  if (filter.assignedTo !== undefined) {
    conditions.push(
      sql`EXISTS (SELECT 1 FROM ${recipientAssignments} WHERE ${recipientAssignments.recipientId} = ${visitLogs.recipientId} AND ${recipientAssignments.userId} = ${filter.assignedTo})`,
    );
  }
  if (filter.source) conditions.push(eq(visitLogs.source, filter.source));
  if (filter.recipientId) conditions.push(eq(visitLogs.recipientId, filter.recipientId));
  if (filter.from) conditions.push(gte(visitLogs.visitDate, filter.from));
  if (filter.to) conditions.push(lte(visitLogs.visitDate, filter.to));
  if (filter.after) {
    // 정렬이 모두 내림차순이라 행 비교 하나로 "이 줄보다 뒤"를 고릅니다.
    conditions.push(
      sql`(${isDraft}, ${visitLogs.visitDate}, ${visitLogs.createdAt}, ${visitLogs.id}) < (${filter.after.isDraft ? 1 : 0}::int, ${filter.after.visitDate}::date, ${filter.after.createdAtText}::timestamptz, ${filter.after.id}::uuid)`,
    );
  }
  return db
    .select({
      id: visitLogs.id,
      recipientId: visitLogs.recipientId,
      recipientName: recipients.name,
      careWorkerId: visitLogs.careWorkerId,
      status: visitLogs.status,
      source: visitLogs.source,
      documentId: visitLogs.documentId,
      visitDate: visitLogs.visitDate,
      startTime: visitLogs.startTime,
      endTime: visitLogs.endTime,
      serviceType: visitLogs.serviceType,
      health: visitLogs.health,
      mealStatus: visitLogs.mealStatus,
      medication: visitLogs.medication,
      emotion: visitLogs.emotion,
      confirmedAt: visitLogs.confirmedAt,
      createdAt: visitLogs.createdAt,
      createdAtText: sql<string>`${visitLogs.createdAt}::text`,
    })
    .from(visitLogs)
    .innerJoin(recipients, eq(recipients.id, visitLogs.recipientId))
    .where(and(...conditions))
    .orderBy(desc(isDraft), desc(visitLogs.visitDate), desc(visitLogs.createdAt), desc(visitLogs.id))
    .limit(filter.limit);
}

export interface DocumentListFilter {
  /** `VisitLogListFilter.assignedTo`와 같습니다. */
  assignedTo?: string | undefined;
  /** 이 사용자가 올린 문서만 읽습니다(생활지원사). */
  uploadedBy?: string | undefined;
  recipientId?: string | undefined;
  /** 올린 날(한국 날짜) 기준. 문서에는 방문일이 없습니다. */
  from?: string | undefined;
  to?: string | undefined;
  after?: { createdAtText: string; id: string } | undefined;
  limit: number;
}

/**
 * 읽는 중(`UPLOADED`·`EXTRACTING`)이거나 추출 실패(`FAILED`)인 문서를 올린 시각 최신순으로 읽습니다.
 * 추출이 끝난 문서는 `DRAFT` 기록 줄이 대신하고, 보존 기간이 지나 파일을 지운 문서는 뺍니다.
 */
export async function listPendingDocuments(db: DbExecutor, filter: DocumentListFilter) {
  const conditions: SQL[] = [inArray(documents.status, ["UPLOADED", "EXTRACTING", "FAILED"]), isNull(documents.originalDeletedAt)];
  if (filter.assignedTo !== undefined) {
    conditions.push(
      sql`EXISTS (SELECT 1 FROM ${recipientAssignments} WHERE ${recipientAssignments.recipientId} = ${documents.recipientId} AND ${recipientAssignments.userId} = ${filter.assignedTo})`,
    );
  }
  if (filter.uploadedBy !== undefined) conditions.push(eq(documents.uploadedBy, filter.uploadedBy));
  if (filter.recipientId) conditions.push(eq(documents.recipientId, filter.recipientId));
  const uploadedOn = sql`(${documents.createdAt} AT TIME ZONE 'Asia/Seoul')::date`;
  if (filter.from) conditions.push(sql`${uploadedOn} >= ${filter.from}::date`);
  if (filter.to) conditions.push(sql`${uploadedOn} <= ${filter.to}::date`);
  if (filter.after) {
    conditions.push(sql`(${documents.createdAt}, ${documents.id}) < (${filter.after.createdAtText}::timestamptz, ${filter.after.id}::uuid)`);
  }
  return db
    .select({
      id: documents.id,
      recipientId: documents.recipientId,
      recipientName: recipients.name,
      status: documents.status,
      failReason: documents.failReason,
      createdAt: documents.createdAt,
      createdAtText: sql<string>`${documents.createdAt}::text`,
    })
    .from(documents)
    .innerJoin(recipients, eq(recipients.id, documents.recipientId))
    .where(and(...conditions))
    .orderBy(desc(documents.createdAt), desc(documents.id))
    .limit(filter.limit);
}
