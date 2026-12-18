import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import * as schema from "../db/schema/index.js";
import type { DbExecutor } from "../queue/outbox.js";

// 보완 요청을 누가 받는가 (명세 04 F-RPT-06 3번, 이슈 #156). 그 날짜의 안부확인을 입력한 생활지원사이고, 입력한 사람이 없으면 배정 생활지원사 전원입니다.
// 안부확인을 입력했다는 것은 확정(`CONFIRMED`)되었거나 새 기록으로 교체(`SUPERSEDED`)된 기록이 있다는 뜻입니다.
// 홈 요약의 건수, 보완 요청 목록, 반려 알림이 같은 기준을 씁니다.
// 사건 보고서(`P1`, #178)는 그 사건을 조치한 담당자 한 명이 보완합니다(04 F-RPT-06 끝). "조치한 담당자"는 그 사건에서 가장 나중에
// 조치(현장 대응·오탐·119 신고)를 기록한 담당자입니다. "다음 담당자에게 알림"(`ESCALATE_CHAIN`)은 넘긴 것이라 조치로 세지 않습니다.
// 명세가 이 기준을 정하지 않아 `[제안]`입니다(사건 상세의 `action`이 "가장 나중 조치"인 것과 맞춤).

const { incidentActions, incidents, recipientAssignments, reports, users, visitLogs } = schema;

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

/** 사건의 "조치한 담당자" ID를 돌려주는 부분 쿼리. `incidentIdSql`은 사건 ID 식입니다. */
const incidentActorOf = (incidentIdSql: SQL) =>
  sql`(select a.user_id from ${incidentActions} a where a.incident_id = ${incidentIdSql} and a.action_type <> 'ESCALATE_CHAIN' order by a.acted_at desc, a.created_at desc limit 1)`;

/** `reports`를 읽는 쿼리의 조건: 이 사용자가 조치한 사건의 사건 보고서. 배정 조건은 호출한 쪽이 따로 겁니다. */
export const incidentSupplementVisibleTo = (userId: string): SQL =>
  sql`(${reports.type} = 'INCIDENT' and ${incidentActorOf(sql`${reports.incidentId}`)} = ${userId}::uuid)`;

/**
 * 사건 보고서의 보완을 맡는 담당자(조치한 담당자). 쓸 수 있는 계정이고 지금도 그 대상자에 배정돼 있어야 합니다.
 * 아니거나 조치가 없으면 null입니다(반려는 409). 배정이 풀린 사람은 보완 목록에서도 보이지 않으므로 같은 기준을 둡니다.
 */
export async function findIncidentSupplementUser(db: DbExecutor, incidentId: string): Promise<string | null> {
  const [row] = await db
    .select({ userId: users.id })
    .from(users)
    .where(
      and(
        sql`${users.id} = ${incidentActorOf(sql`${incidentId}::uuid`)}`,
        eq(users.status, "ACTIVE"),
        isNull(users.deletedAt),
        sql`exists (select 1 from ${recipientAssignments} ra join ${incidents} i on i.recipient_id = ra.recipient_id where i.id = ${incidentId}::uuid and ra.user_id = ${users.id})`,
      ),
    )
    .limit(1);
  return row?.userId ?? null;
}
