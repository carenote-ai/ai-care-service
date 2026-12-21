import { incidentSupplementVisibleTo, supplementVisibleTo } from "@ai-care/shared/reports";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import type { Role } from "@ai-care/contracts";
import { and, eq, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import { recipientAccessSql } from "../auth/assignment.js";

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
 * 반려된 사건 보고서(`P1`, #178)는 내가 그 사건을 조치한 담당자일 때 셉니다. 보완 요청 목록(`ST-070`)과 같은 기준입니다.
 */
export async function countSupplementRequests(db: DbExecutor, userId: string): Promise<number> {
  const [row] = await db
    .select({ count: countOf })
    .from(reports)
    .where(
      and(
        eq(reports.status, "REJECTED"),
        sql`${reports.recipientId} in ${assignedRecipientIds(userId)}`,
        sql`((${reports.type} = 'DAILY' and ${supplementVisibleTo(userId)}) or ${incidentSupplementVisibleTo(userId)})`,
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

/**
 * 읽지 않은 알림 수: 내게 온 알림 중 아직 열람(`READ`)·조치(`ACTED`)하지 않은 것(`QUEUED`·`SENT`·`DELIVERED`). 발송 실패(`FAILED`)는 세지 않습니다.
 * 푸시 토큰이 없어 보내지 않은 알림(`QUEUED`로 남음)도 알림함에 보이므로 함께 셉니다(#1057).
 * 알림함 목록(`GET /notifications`, #180)과 같은 기준으로, 배정이 빠지거나 보호자 연결이 끊긴 대상자의 알림은 세지 않습니다(목록에 없어 읽을 수 없으므로).
 */
export async function countUnreadNotifications(db: DbExecutor, actor: { userId: string; role: Role }): Promise<number> {
  const targetRecipientId = sql`coalesce(${incidents.recipientId}, ${notifications.recipientId})`;
  const [row] = await db
    .select({ count: countOf })
    .from(notifications)
    .leftJoin(incidents, eq(incidents.id, notifications.incidentId))
    .where(
      and(
        eq(notifications.userId, actor.userId),
        inArray(notifications.status, ["QUEUED", "SENT", "DELIVERED"]),
        or(sql`${targetRecipientId} is null`, recipientAccessSql(actor, targetRecipientId)),
      ),
    );
  return row?.count ?? 0;
}
