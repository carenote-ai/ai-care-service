import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

// 안부확인 기록 DB 접근 (이슈 #114). 로직 없이 SQL만 둡니다.

const { recipients, reports, visitLogs } = schema;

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

/** 주소 확인 "아니오"로 저장하면 "주소 확인 필요" 표시를 채웁니다. 이미 표시돼 있으면 처음 시각을 둡니다(비우는 것은 #90 `PATCH /recipients`). */
export async function markAddressCheckRequired(db: DbExecutor, recipientId: string): Promise<void> {
  await db
    .update(recipients)
    .set({ addressCheckRequiredAt: new Date(), updatedAt: new Date() })
    .where(and(eq(recipients.id, recipientId), isNull(recipients.addressCheckRequiredAt)));
}
