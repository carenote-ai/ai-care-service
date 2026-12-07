import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, eq, inArray, ne, notInArray, sql } from "drizzle-orm";

// 홈 요약(`GET /users/me/summary`)이 읽는 건수 쿼리 (이슈 #289). 모두 "내게 배정된 대상자"(`recipient_assignments`)로 좁히고, 지워진 대상자는 뺍니다.
// 건수만 읽습니다. 대상자 이름·주소·전화번호 같은 칼럼은 고르지 않습니다.

const { CLOSED_INCIDENT_STATUSES, documents, incidents, notifications, recipientAssignments, recipients, reports, visitLogs } = schema;

/** 내게 배정된 지워지지 않은 대상자 ID들(서브쿼리) */
const assignedRecipientIds = (userId: string) =>
  sql`(select ra.recipient_id from ${recipientAssignments} ra join ${recipients} rc on rc.id = ra.recipient_id where ra.user_id = ${userId} and rc.deleted_at is null)`;

const countOf = sql<number>`count(*)::int`;

/**
 * 진행 중인 사건 수: 배정된 대상자의 끝나지 않은 낙상·도움 요청 사건(회복 확인 대기·119 전환 포함).
 * 누움 확인 요청(`LYING_LONG`)은 따로 세는 건수라 뺍니다(명세 06장 8-4의 `lyingChecks`). 끝난 뒤 60분 "대응 중" 카드는 사건 목록(`GET /incidents`)이 줍니다.
 */
export async function countActiveIncidents(db: DbExecutor, userId: string): Promise<number> {
  const [row] = await db
    .select({ count: countOf })
    .from(incidents)
    .where(
      and(
        ne(incidents.type, "LYING_LONG"),
        notInArray(incidents.status, [...CLOSED_INCIDENT_STATUSES]),
        sql`${incidents.recipientId} in ${assignedRecipientIds(userId)}`,
      ),
    );
  return row?.count ?? 0;
}

/**
 * 보완 요청 수: 반려된(`REJECTED`) 일일 보고서 중 그 날짜의 안부확인을 내가 입력했거나, 입력한 사람이 없는 것(명세 04 F-RPT-06 3번).
 * 안부확인을 입력했다는 것은 확정(`CONFIRMED`)되었거나 새 기록으로 교체(`SUPERSEDED`)된 기록이 있다는 뜻입니다.
 * 사건 보고서의 반려(`P1`, 조치한 담당자에게 감)는 세지 않습니다.
 */
export async function countSupplementRequests(db: DbExecutor, userId: string): Promise<number> {
  const entered = (extra: ReturnType<typeof sql>) =>
    sql`exists (select 1 from ${visitLogs} v where v.recipient_id = ${reports.recipientId} and v.visit_date = ${reports.reportDate} and v.status in ('CONFIRMED', 'SUPERSEDED') ${extra})`;
  const [row] = await db
    .select({ count: countOf })
    .from(reports)
    .where(
      and(
        eq(reports.type, "DAILY"),
        eq(reports.status, "REJECTED"),
        sql`${reports.recipientId} in ${assignedRecipientIds(userId)}`,
        sql`(${entered(sql`and v.care_worker_id = ${userId}`)} or not ${entered(sql``)})`,
      ),
    );
  return row?.count ?? 0;
}

/** 추출 확인 대기 수: 내가 올린 PDF 중 추출이 끝났고(`EXTRACTED`) 그 기록이 아직 작성 중(`DRAFT`)인 것. */
export async function countPendingExtractions(db: DbExecutor, userId: string): Promise<number> {
  const [row] = await db
    .select({ count: countOf })
    .from(documents)
    .where(
      and(
        eq(documents.uploadedBy, userId),
        eq(documents.status, "EXTRACTED"),
        sql`${documents.recipientId} in ${assignedRecipientIds(userId)}`,
        sql`exists (select 1 from ${visitLogs} v where v.document_id = ${documents.id} and v.status = 'DRAFT')`,
      ),
    );
  return row?.count ?? 0;
}

/** 검토 대기 보고서 수: 배정된 대상자의 `PENDING_REVIEW` 보고서. */
export async function countPendingReports(db: DbExecutor, userId: string): Promise<number> {
  const [row] = await db
    .select({ count: countOf })
    .from(reports)
    .where(and(eq(reports.status, "PENDING_REVIEW"), sql`${reports.recipientId} in ${assignedRecipientIds(userId)}`));
  return row?.count ?? 0;
}

/** 읽지 않은 알림 수: 내게 온 알림 중 FCM이 받았지만(`SENT`) 아직 열람(`READ`)·조치(`ACTED`)하지 않은 것(`DELIVERED` 포함). */
export async function countUnreadNotifications(db: DbExecutor, userId: string): Promise<number> {
  const [row] = await db
    .select({ count: countOf })
    .from(notifications)
    .where(and(eq(notifications.userId, userId), inArray(notifications.status, ["SENT", "DELIVERED"])));
  return row?.count ?? 0;
}
