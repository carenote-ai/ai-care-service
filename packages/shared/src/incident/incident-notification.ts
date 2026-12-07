import { idempotencyKey, type NotificationType, type PushTarget, type Step } from "@ai-care/contracts";
import { notificationEvents, notifications } from "../db/schema/index.js";
import { createEnvelope } from "../queue/envelope.js";
import type { OutboxContext } from "../queue/outbox.js";

// 사건 알림(긴급 채널) 요청 함수. `notifications` 행(QUEUED)과 이력, 아웃박스 `PUSH_SEND`(긴급 큐)를 호출한 쪽 트랜잭션 안에서 함께 만듭니다.
// 사건 생성(#100), 2차 전이(#103), 재확인 뒤 1차 시작(#105), DLQ 처리기가 같은 함수를 씁니다. 실제 FCM 발송은 #98·#102 워커가 합니다.
// 메시지에는 알림 ID·단계·수신자 종류만 싣습니다(06장 4). 문구(이름 포함)는 `notifications`에만 있습니다.

export interface IncidentNotificationInput {
  incidentId: string;
  /** 받는 사람(사용자 ID) */
  userId: string;
  type: NotificationType;
  /** 체인 단계 발송(1·2차 담당자에게 처음 보내는 단계 알림 등)에만 싣습니다. 보호자·늦은 기록 알림은 null(06장 4, 부록 B 170번). */
  step: Step | null;
  target: Extract<PushTarget, "ASSIGNEE" | "GUARDIAN">;
  title: string;
  body: string;
  /** 사건의 추적 ID */
  traceId: string;
}

export async function requestIncidentNotification(ctx: OutboxContext, input: IncidentNotificationInput): Promise<{ notificationId: string }> {
  const { tx } = ctx;
  const [created] = await tx
    .insert(notifications)
    .values({
      userId: input.userId,
      type: input.type,
      channel: "EMERGENCY",
      incidentId: input.incidentId,
      step: input.step,
      status: "QUEUED",
      title: input.title,
      body: input.body,
    })
    .returning({ id: notifications.id });
  if (!created) {
    throw new Error("알림 행을 만들지 못했습니다");
  }
  await tx.insert(notificationEvents).values({ notificationId: created.id, status: "QUEUED", occurredAt: new Date(), source: "API" });
  await ctx.enqueue({
    queue: "EMERGENCY",
    message: createEnvelope({
      type: "PUSH_SEND",
      idempotencyKey: idempotencyKey.pushSend(created.id),
      traceId: input.traceId,
      incidentId: input.incidentId,
      payload: { notificationId: created.id, step: input.step, target: input.target },
    }),
  });
  return { notificationId: created.id };
}
