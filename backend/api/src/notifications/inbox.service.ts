import type { NotificationInboxItem, NotificationInboxQuery } from "@ai-care/contracts";
import { appErrorOf, decodeCursor, encodeCursor } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { NotificationReader } from "./notifications.service.js";

// 내 알림함 `GET /notifications` (명세 03 F-NTF-04, 05장 `CM-050`, 이슈 #180). `status`가 없는 호출입니다(`status=FAILED`는 관리자 발송 실패 이력, #137).
// - 받는 사람 본인의 알림 중 이미 보낸 것(`SENT`·`DELIVERED`·`READ`·`ACTED`)만 최신순으로 줍니다. 보내기 전(`QUEUED`)·실패(`FAILED`)는 나오지 않습니다.
// - 대상자에 딸린 알림은 받는 사람이 지금도 그 대상자에 접근할 수 있을 때만 나옵니다. 배정이 빠지거나 보호자 연결이 끊긴 뒤에는 이름이 든 옛 문구가 목록에 남지 않습니다(`getNotificationContent`와 같은 기준).
// - 응답 칸은 `NotificationInboxItem`의 허용 목록입니다. 푸시 토큰·도착 보고 토큰 해시·실패 사유는 읽지도 않습니다. 읽기만 하고 알림 행을 고치지 않습니다.
// - 관리자·대상자 폰은 이 목록을 쓰지 않습니다(403 `AUTH_ROLE_FORBIDDEN`). 라우터의 역할 확인과 별도로 여기서 한 번 더 확인합니다(규약 5-5).

const { guardians, incidents, notifications, recipientAssignments } = schema;

const CursorPayload = z.object({ t: z.iso.datetime({ offset: true }), id: z.uuid() });

/** 보낸 뒤의 상태. 이 중 `READ`·`ACTED`가 읽음입니다(홈 요약의 `unreadNotifications`는 나머지 둘). */
const SENT_STATUSES = ["SENT", "DELIVERED", "READ", "ACTED"] as const;

const createdAtKey = sql<string>`to_char(${notifications.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export async function listInbox(
  db: DbExecutor,
  actor: NotificationReader,
  query: NotificationInboxQuery,
): Promise<{ items: NotificationInboxItem[]; nextCursor: string | null }> {
  if (actor.role !== "CARE_WORKER" && actor.role !== "SOCIAL_WORKER" && actor.role !== "GUARDIAN") {
    throw appErrorOf("AUTH_ROLE_FORBIDDEN");
  }
  const after = query.cursor ? decodeCursor(query.cursor, CursorPayload) : undefined;

  const targetRecipientId = sql`coalesce(${incidents.recipientId}, ${notifications.recipientId})`;
  const stillAccessible =
    actor.role === "GUARDIAN"
      ? sql`exists (select 1 from ${guardians} where ${guardians.recipientId} = ${targetRecipientId} and ${guardians.userId} = ${actor.userId} and ${isNull(guardians.unlinkedAt)})`
      : sql`exists (select 1 from ${recipientAssignments} where ${recipientAssignments.recipientId} = ${targetRecipientId} and ${recipientAssignments.userId} = ${actor.userId})`;

  const conditions: SQL[] = [eq(notifications.userId, actor.userId), inArray(notifications.status, [...SENT_STATUSES])];
  const access = or(sql`${targetRecipientId} is null`, stillAccessible);
  if (access) conditions.push(access);
  if (query.channel !== undefined) conditions.push(eq(notifications.channel, query.channel));
  if (after) conditions.push(sql`(${notifications.createdAt}, ${notifications.id}) < (${after.t}::timestamptz, ${after.id}::uuid)`);

  const rows = await db
    .select({
      id: notifications.id,
      type: notifications.type,
      channel: notifications.channel,
      step: notifications.step,
      incidentId: notifications.incidentId,
      reportId: notifications.reportId,
      visitLogId: notifications.visitLogId,
      recipientId: notifications.recipientId,
      title: notifications.title,
      body: notifications.body,
      status: notifications.status,
      createdAt: notifications.createdAt,
      createdAtKey,
    })
    .from(notifications)
    .leftJoin(incidents, eq(incidents.id, notifications.incidentId))
    .where(and(...conditions))
    .orderBy(desc(notifications.createdAt), desc(notifications.id))
    .limit(query.limit + 1);

  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((row) => ({
      id: row.id,
      type: row.type,
      channel: row.channel,
      step: row.step === 1 || row.step === 2 ? row.step : null,
      incidentId: row.incidentId,
      reportId: row.reportId,
      visitLogId: row.visitLogId,
      recipientId: row.recipientId,
      title: row.title,
      body: row.body,
      createdAt: row.createdAt.toISOString(),
      isRead: row.status === "READ" || row.status === "ACTED",
    })),
    nextCursor: rows.length > query.limit && last ? encodeCursor({ t: last.createdAtKey, id: last.id }) : null,
  };
}
