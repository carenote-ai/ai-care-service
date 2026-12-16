import { and, eq, isNull, sql } from "drizzle-orm";
import * as schema from "../db/schema/index.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import type { DbExecutor, OutboxContext } from "../queue/outbox.js";

// 일일 리포트 알림 (명세 04 F-RPT-01 6번, F-VLOG-02 8번, 이슈 #116 할 일 6·8). 받는 사람은 대상자에게 배정한 사회복지사입니다.

const { notifications, recipientAssignments, reports, users } = schema;

export async function findAssignedSocialWorkers(db: DbExecutor, recipientId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: users.id })
    .from(recipientAssignments)
    .innerJoin(users, eq(users.id, recipientAssignments.userId))
    .where(and(eq(recipientAssignments.recipientId, recipientId), eq(users.role, "SOCIAL_WORKER"), eq(users.status, "ACTIVE"), isNull(users.deletedAt)));
  return rows.map((row) => row.userId);
}

/**
 * "검토할 보고서" 알림을 사회복지사와 보고서 날짜마다 한 번만 만듭니다. 보고서를 `PENDING_REVIEW`로 바꾼 트랜잭션 안에서 부릅니다.
 * 동시에 끝난 다른 대상자의 보고서가 같은 알림을 만들지 않도록 (사회복지사, 날짜)를 트랜잭션이 끝날 때까지 잠급니다.
 */
export async function requestReportPendingNotifications(ctx: OutboxContext, input: { recipientId: string; reportId: string; date: string; traceId: string }): Promise<void> {
  // 여러 보고서가 같은 순서로 잠그도록 정렬합니다(교착 방지).
  for (const userId of (await findAssignedSocialWorkers(ctx.tx, input.recipientId)).sort()) {
    await ctx.tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`REPORT_PENDING:${userId}:${input.date}`}, 0))`);
    const [sent] = await ctx.tx
      .select({ id: notifications.id })
      .from(notifications)
      .innerJoin(reports, eq(reports.id, notifications.reportId))
      .where(and(eq(notifications.userId, userId), eq(notifications.type, "REPORT_PENDING"), eq(reports.type, "DAILY"), eq(reports.reportDate, input.date)))
      .limit(1);
    if (!sent) {
      await requestGeneralNotification(ctx, { userId, type: "REPORT_PENDING", reference: { kind: "report", id: input.reportId }, traceId: input.traceId });
    }
  }
}
