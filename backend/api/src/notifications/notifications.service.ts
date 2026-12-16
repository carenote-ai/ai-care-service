import type { NotificationChannel, NotificationStatus, NotificationType, Role } from "@ai-care/contracts";
import { notFound } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { assertRecipientAccess } from "../auth/assignment.js";

// 알림 1건의 문구와 대상 조회 (명세 06장 2-4 `GET /notifications/{notificationId}`, F-NTF-02, 이슈 #102 할 일 5번).
// 푸시에는 이름이 없으므로(보안 SR-17) 앱이 로그인 상태에서 이 조회로 문구를 받습니다. 받는 사람 본인의 알림만 내줍니다.
// 이 파일은 서비스 계층입니다. 라우트가 이 결과에서 `NotificationContentResponse`의 칸만 골라 담습니다(허용 목록).

const { incidents, notifications } = schema;

export interface NotificationContent {
  notificationId: string;
  type: NotificationType;
  channel: NotificationChannel;
  status: NotificationStatus;
  /** 체인 단계 알림만. 보호자·일반 알림은 null */
  step: 1 | 2 | null;
  /** 눌렀을 때 열 대상 */
  incidentId: string | null;
  reportId: string | null;
  visitLogId: string | null;
  recipientId: string | null;
  /** 템플릿으로 만든 문구. 대상자 성명이 들어 있을 수 있습니다. */
  title: string;
  body: string;
  createdAt: Date;
}

export interface NotificationReader {
  userId: string;
  role: Role;
}

/**
 * 알림 문구를 내줍니다.
 * - 받는 사람이 아니면(없는 알림 포함) 404 `RESOURCE_NOT_FOUND`. 남의 알림이 있는지 알려 주지 않으려고 같은 응답을 씁니다.
 * - 사건 알림은 받는 사람이 지금도 그 대상자에게 접근할 수 있어야 합니다(배정이 빠진 뒤의 옛 알림에서 이름이 새지 않게, 403 `RECIPIENT_NOT_ASSIGNED`).
 */
export async function getNotificationContent(db: DbExecutor, reader: NotificationReader, notificationId: string): Promise<NotificationContent> {
  if (!z.uuid().safeParse(notificationId).success) {
    throw notFound();
  }
  const [row] = await db
    .select({
      id: notifications.id,
      userId: notifications.userId,
      type: notifications.type,
      channel: notifications.channel,
      status: notifications.status,
      step: notifications.step,
      incidentId: notifications.incidentId,
      reportId: notifications.reportId,
      visitLogId: notifications.visitLogId,
      recipientId: notifications.recipientId,
      title: notifications.title,
      body: notifications.body,
      createdAt: notifications.createdAt,
    })
    .from(notifications)
    .where(eq(notifications.id, notificationId))
    .limit(1);
  if (!row || row.userId !== reader.userId) {
    throw notFound();
  }

  // 사건에 딸린 알림은 사건의 대상자에 접근할 수 있을 때만 보여 줍니다.
  let recipientId = row.recipientId;
  if (row.incidentId !== null) {
    const [incident] = await db.select({ recipientId: incidents.recipientId }).from(incidents).where(eq(incidents.id, row.incidentId)).limit(1);
    recipientId = incident?.recipientId ?? recipientId;
  }
  if (recipientId !== null) {
    await assertRecipientAccess(db, reader, recipientId);
  }

  return {
    notificationId: row.id,
    type: row.type,
    channel: row.channel,
    status: row.status,
    step: row.step === 1 || row.step === 2 ? row.step : null,
    incidentId: row.incidentId,
    reportId: row.reportId,
    visitLogId: row.visitLogId,
    recipientId: row.recipientId,
    title: row.title,
    body: row.body,
    createdAt: row.createdAt,
  };
}
