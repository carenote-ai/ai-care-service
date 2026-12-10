import type { FailedNotificationListItem, FailedNotificationListQuery } from "@ai-care/contracts";
import { appErrorOf, decodeCursor, encodeCursor } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

// 관리자 발송 실패 이력 `GET /notifications?status=FAILED` (명세 02 F-ADM-02, 05장 9 `AD-062`, 이슈 #137).
// 관리자만 부릅니다. 라우터의 역할 확인과 별도로 여기서 한 번 더 확인합니다(규약 5-5). 읽기만 하고 알림 행을 고치지 않습니다.
// 알림 제목·본문(대상자 성명이 들어 있을 수 있음), 전화번호, 도착 보고 토큰은 읽지도 않습니다. 수신자는 이름과 역할만 줍니다.
// `status`가 `FAILED`인 알림만 나옵니다. 그 상태와 `dlq_result`는 발송 실패 처리(#106)와 DLQ 처리기가 채웁니다.

const { incidents, notificationEvents, notifications, recipients, users } = schema;

const CursorPayload = z.object({ t: z.iso.datetime({ offset: true }), id: z.uuid() });

/** 실패가 기록된 시각. `notification_events`의 `FAILED`가 없으면 알림 행을 마지막으로 고친 시각입니다. */
const failedAt = sql<Date>`coalesce(${notificationEvents.occurredAt}, ${notifications.updatedAt})`;

/** 실패 사유는 코드만 내보냅니다. 코드 모양이 아니면(문장 등) `UNKNOWN`으로 바꿉니다. */
function failReasonOf(reason: string | null): string | null {
  if (reason === null) return null;
  return /^[A-Za-z0-9_.:-]{1,60}$/.test(reason) ? reason : "UNKNOWN";
}

export async function listFailedNotifications(
  db: DbExecutor,
  actor: { userId: string; role: string },
  query: FailedNotificationListQuery,
): Promise<{ items: FailedNotificationListItem[]; nextCursor: string | null }> {
  if (actor.role !== "ADMIN") throw appErrorOf("AUTH_ROLE_FORBIDDEN");
  const after = query.cursor ? decodeCursor(query.cursor, CursorPayload) : undefined;
  const [admin] = await db.select({ agencyId: users.agencyId }).from(users).where(eq(users.id, actor.userId)).limit(1);
  const agencyId = admin?.agencyId ?? null;

  const receiver = users;
  const conditions: SQL[] = [eq(notifications.status, "FAILED")];
  // 기관이 있는 관리자는 자기 기관의 것만 봅니다: 사건 알림은 대상자의 기관, 그 밖의 알림은 수신자의 기관.
  if (agencyId !== null) conditions.push(sql`coalesce(${recipients.agencyId}, ${receiver.agencyId}) = ${agencyId}`);
  if (after) conditions.push(sql`(${failedAt}, ${notifications.id}) < (${after.t}::timestamptz, ${after.id}::uuid)`);

  const rows = await db
    .select({
      id: notifications.id,
      failedAt: failedAt.mapWith(notifications.updatedAt),
      failedAtKey: sql<string>`to_char(${failedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      type: notifications.type,
      channel: notifications.channel,
      step: notifications.step,
      failReason: notifications.failReason,
      retryCount: notifications.retryCount,
      dlqResult: notifications.dlqResult,
      incidentId: incidents.id,
      displayNo: incidents.displayNo,
      isTest: incidents.isTest,
      receiverId: receiver.id,
      receiverName: receiver.name,
      receiverRole: receiver.role,
    })
    .from(notifications)
    .leftJoin(notificationEvents, and(eq(notificationEvents.notificationId, notifications.id), eq(notificationEvents.status, "FAILED")))
    .leftJoin(incidents, eq(incidents.id, notifications.incidentId))
    .leftJoin(recipients, eq(recipients.id, sql`coalesce(${incidents.recipientId}, ${notifications.recipientId})`))
    .leftJoin(receiver, eq(receiver.id, notifications.userId))
    .where(and(...conditions))
    .orderBy(desc(failedAt), desc(notifications.id))
    .limit(query.limit + 1);

  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((row) => ({
      id: row.id,
      failedAt: row.failedAt.toISOString(),
      type: row.type,
      channel: row.channel,
      incident: row.incidentId !== null && row.displayNo !== null && row.isTest !== null ? { id: row.incidentId, displayNo: row.displayNo, isTest: row.isTest } : null,
      step: row.step === 1 || row.step === 2 ? row.step : null,
      receiver: row.receiverId !== null && row.receiverName !== null && row.receiverRole !== null ? { id: row.receiverId, name: row.receiverName, role: row.receiverRole } : null,
      failReason: failReasonOf(row.failReason),
      retryCount: row.retryCount,
      dlqResult: row.dlqResult,
    })),
    nextCursor: rows.length > query.limit && last ? encodeCursor({ t: last.failedAtKey, id: last.id }) : null,
  };
}
