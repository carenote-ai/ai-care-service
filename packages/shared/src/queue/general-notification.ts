import { idempotencyKey, NotificationType } from "@ai-care/contracts";
import { eq } from "drizzle-orm";
import { notificationEvents, notifications, pushTokens } from "../db/schema/index.js";
import { createEnvelope, OutboxInputError } from "./envelope.js";
import type { OutboxContext } from "./outbox.js";

// 일반 알림 요청 함수 (이슈 #85 할 일 10번, 명세 F-NTF-01·F-NTF-02, 부록 B 185번).
// 계정 승인, 배정 변경, 기기 끊김, 보고서·문서 알림처럼 일반 푸시를 보내는 이슈는 모두 이 함수를 부릅니다.
// 실제 FCM 발송은 #98 워커가 합니다.

/** 일반 채널로 보내는 알림 종류와 가리키는 대상(명세 5장 알림 종류별 도착 화면 표). */
export const GENERAL_NOTIFICATIONS = {
  INCIDENT_RECOVERED: { reference: ["incident"], title: "움직임이 확인되었습니다", body: "사건 화면에서 상태를 확인해 주세요." },
  INCIDENT_NOT_RESUMED: { reference: ["incident"], title: "자동으로 이어 가지 않은 사건이 있습니다", body: "사건 화면에서 확인해 주세요." },
  CONTACT_VIEW_ENDING: { reference: ["incident"], title: "연락처 열람이 곧 끝납니다", body: "필요하면 열람을 연장해 주세요." },
  INCIDENT_CLOSED: { reference: ["incident"], title: "사건이 종료되었습니다", body: "사건 기록에서 결과를 확인할 수 있습니다." },
  // 닫은 뒤 확인(F-INC-10 3번)에서 닫은 담당자에게 한 번 가는 일반 알림과, 출동 확인(F-INC-11 4번)의 결과 입력 요청. 문구는 #135의 [제안]입니다.
  INCIDENT_CLOSE_CHECK: { reference: ["incident"], title: "오탐으로 닫은 사건을 다시 확인하고 있습니다", body: "앉거나 선 모습이 보이지 않아 다른 담당자에게 확인을 요청했습니다." },
  DISPATCH_CHECK: { reference: ["incident"], title: "출동 결과를 입력해 주세요", body: "사건 화면에서 결과를 입력해 주세요." },
  REPORT_PENDING: { reference: ["report"], title: "검토할 보고서가 있습니다", body: "보고서를 확인하고 승인하거나 반려해 주세요." },
  REPORT_REJECTED: { reference: ["report"], title: "보고서가 반려되었습니다", body: "반려 사유를 확인하고 보완해 주세요." },
  REPORT_DELIVERED: { reference: ["report"], title: "보고서가 전달되었습니다", body: "전달된 보고서를 확인할 수 있습니다." },
  VISIT_FLAG: { reference: ["visitLog"], title: "확인이 필요한 안부확인 기록이 있습니다", body: "기록을 확인해 주세요." },
  VISIT_LOG_CHANGED: { reference: ["visitLog"], title: "안부확인 기록이 변경되었습니다", body: "변경된 기록을 확인해 주세요." },
  DOCUMENT_EXTRACTED: { reference: ["visitLog", "recipient"], title: "문서 내용을 읽었습니다", body: "읽어 낸 내용을 확인해 주세요." },
  DEVICE_OFFLINE: { reference: ["recipient"], title: "기기 연결이 끊겼습니다", body: "감지 기기의 연결 상태를 확인해 주세요." },
  // 도움 요청이 1시간 상한을 넘어 새 사건을 만들지 않았을 때 1차 담당자에게(F-DET-05, 보안 SR-35). 문구는 #170의 [제안]입니다.
  HELP_REQUEST_LIMITED: { reference: ["recipient"], title: "도움 요청이 너무 많이 들어왔습니다", body: "새 사건을 만들지 않았습니다. 대상자 상태를 확인해 주세요." },
  ASSIGNMENT_CHANGED: { reference: ["recipient"], title: "담당 대상자가 바뀌었습니다", body: "대상자 목록에서 확인해 주세요." },
  // 조건이 맞아 서버가 자동으로 운영 중으로 바꿨을 때 1·2차 담당자에게(F-RCP-02 7번, 부록 B 356번 `[제안]`, #956). 문구는 #956의 [제안]입니다.
  RECIPIENT_ACTIVATED: { reference: ["recipient"], title: "대상자 운영이 시작되었습니다", body: "대상자 화면에서 상태를 확인해 주세요." },
  ACCOUNT_APPROVED: { reference: [], title: "가입이 승인되었습니다", body: "로그인해서 서비스를 쓸 수 있습니다." },
  SESSION_EXPIRING: { reference: [], title: "로그인이 곧 만료됩니다", body: "계속 쓰려면 다시 로그인해 주세요." },
} as const satisfies Partial<
  Record<NotificationType, { reference: readonly ReferenceKind[]; title: string; body: string }>
>;

export type GeneralNotificationType = keyof typeof GENERAL_NOTIFICATIONS;
export type ReferenceKind = "incident" | "report" | "visitLog" | "recipient";

export interface GeneralNotificationInput {
  /** 받는 사람(사용자 ID). 대상자 폰에 보낼 때는 비우고 `recipientDeviceId`를 넣습니다. 둘 중 하나만 넣습니다. */
  userId?: string;
  /** 받는 대상자 폰(F-AUTH-11, #169). 카메라 꺼짐 안내(`DEVICE_OFFLINE`, #170)처럼 대상자 본인에게 보내는 알림에만 씁니다. */
  recipientDeviceId?: string;
  type: GeneralNotificationType;
  /** 알림이 가리키는 대상. 종류마다 허용하는 대상이 정해져 있습니다. */
  reference: { kind: ReferenceKind; id: string } | null;
  traceId: string;
  /**
   * 앱 안 문구(`notifications.title`·`body`, `GET /notifications/{notificationId}`). 생략하면 종류의 고정 문구입니다.
   * 이름이 들어간 문구(사건 종료 #134)를 둘 때 씁니다. 푸시에는 문구를 싣지 않으므로 이름이 푸시로 나가지 않습니다.
   */
  content?: { title: string; body: string };
}

export interface GeneralNotificationResult {
  notificationId: string;
  /** 푸시 토큰이 있어 `PUSH_SEND` 아웃박스를 만들었는지. 없으면 `notifications` 행만 있습니다. */
  isPushQueued: boolean;
}

const REFERENCE_COLUMN = {
  incident: "incidentId",
  report: "reportId",
  visitLog: "visitLogId",
  recipient: "recipientId",
} as const satisfies Record<ReferenceKind, "incidentId" | "reportId" | "visitLogId" | "recipient" | "recipientId">;

/**
 * `notifications` 행(일반 채널)과 아웃박스 `PUSH_SEND`(보고서 큐, `target` `GENERAL`)를 호출한 쪽 트랜잭션 안에서 함께 만듭니다.
 * 받는 사람에게 푸시 토큰이 없으면 `notifications` 행만 만들고(앱의 알림 목록에 보이도록) 아웃박스는 만들지 않습니다(G-50).
 * 커밋한 뒤 `outbox.publishNow(ctx.pendingIds)`를 부르거나, `outbox.transaction` 안에서 부르면 자동으로 보냅니다.
 */
export async function requestGeneralNotification(
  ctx: OutboxContext,
  input: GeneralNotificationInput,
): Promise<GeneralNotificationResult> {
  const template = GENERAL_NOTIFICATIONS[input.type];
  if (!template) {
    throw new OutboxInputError("일반 채널로 보내는 알림 종류가 아닙니다");
  }
  const allowed = template.reference as readonly ReferenceKind[];
  if (input.reference === null ? allowed.length > 0 : !allowed.includes(input.reference.kind)) {
    throw new OutboxInputError("이 알림 종류가 가리킬 수 없는 대상입니다");
  }

  if ((input.userId === undefined) === (input.recipientDeviceId === undefined)) {
    throw new OutboxInputError("받는 사람은 사용자와 대상자 폰 가운데 하나만 넣습니다");
  }

  const { tx } = ctx;
  const [created] = await tx
    .insert(notifications)
    .values({
      userId: input.userId ?? null,
      recipientDeviceId: input.recipientDeviceId ?? null,
      type: input.type,
      channel: "GENERAL",
      status: "QUEUED",
      title: input.content?.title ?? template.title,
      body: input.content?.body ?? template.body,
      ...(input.reference ? { [REFERENCE_COLUMN[input.reference.kind]]: input.reference.id } : {}),
    })
    .returning({ id: notifications.id });
  if (!created) {
    throw new Error("알림 행을 만들지 못했습니다");
  }
  await tx.insert(notificationEvents).values({
    notificationId: created.id,
    status: "QUEUED",
    occurredAt: new Date(),
    source: "API",
  });

  const owner = input.userId !== undefined ? eq(pushTokens.userId, input.userId) : eq(pushTokens.recipientDeviceId, input.recipientDeviceId as string);
  const [token] = await tx.select({ id: pushTokens.id }).from(pushTokens).where(owner).limit(1);
  if (!token) {
    return { notificationId: created.id, isPushQueued: false };
  }
  await ctx.enqueue({
    queue: "REPORT",
    message: createEnvelope({
      type: "PUSH_SEND",
      idempotencyKey: idempotencyKey.pushSend(created.id),
      traceId: input.traceId,
      incidentId: input.reference?.kind === "incident" ? input.reference.id : null,
      payload: { notificationId: created.id, step: null, target: "GENERAL" },
    }),
  });
  return { notificationId: created.id, isPushQueued: true };
}
