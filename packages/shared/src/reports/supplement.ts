import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import * as schema from "../db/schema/index.js";
import type { DbExecutor } from "../queue/outbox.js";

// 보완 요청을 누가 받는가 (명세 04 F-RPT-06 3번, 이슈 #156). 그 날짜의 안부확인을 입력한 생활지원사이고, 입력한 사람이 없으면 배정 생활지원사 전원입니다.
// 안부확인을 입력했다는 것은 확정(`CONFIRMED`)되었거나 새 기록으로 교체(`SUPERSEDED`)된 기록이 있다는 뜻입니다.
// 홈 요약의 건수, 보완 요청 목록, 반려 알림이 같은 기준을 씁니다.

const { recipientAssignments, reports, users, visitLogs } = schema;

const entered = (extra: SQL) =>
  sql`exists (select 1 from ${visitLogs} v where v.recipient_id = ${reports.recipientId} and v.visit_date = ${reports.reportDate} and v.status in ('CONFIRMED', 'SUPERSEDED') ${extra})`;

/** `reports`를 읽는 쿼리의 조건: 이 생활지원사에게 보완을 요청하는 보고서. 배정 조건은 호출한 쪽이 따로 겁니다. */
export const supplementVisibleTo = (userId: string): SQL => sql`(${entered(sql`and v.care_worker_id = ${userId}`)} or not ${entered(sql``)})`;

/** 반려 알림(`REPORT_REJECTED`)을 받을 생활지원사. 배정돼 있고 쓸 수 있는 계정만입니다. */
export async function findSupplementWorkers(db: DbExecutor, reportId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: users.id })
    .from(reports)
    .innerJoin(recipientAssignments, eq(recipientAssignments.recipientId, reports.recipientId))
    .innerJoin(users, eq(users.id, recipientAssignments.userId))
    .where(
      and(
        eq(reports.id, reportId),
        eq(users.role, "CARE_WORKER"),
        eq(users.status, "ACTIVE"),
        isNull(users.deletedAt),
        // `supplementVisibleTo`와 같은 기준을 받는 사람 쪽에서 본 것입니다.
        sql`(${entered(sql`and v.care_worker_id = ${users.id}`)} or not ${entered(sql``)})`,
      ),
    );
  return [...new Set(rows.map((row) => row.userId))];
}
