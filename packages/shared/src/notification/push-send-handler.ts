import type { QueueMessage, Step } from "@ai-care/contracts";
import type { DetectionConfig } from "../config/schema.js";
import { and, eq, isNull, sql } from "drizzle-orm";
import { incidents, notificationEvents, notifications, type DlqResult } from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import { firstNotifyLatencySeconds, testLabel } from "../metrics/catalog.js";
import type { MessageHandler } from "../queue/consumer.js";
import type { OutboxDatabase } from "../queue/outbox.js";
import { issueAckToken } from "./ack-token.js";
import { safeFailReason, type DispatchResult, type NotificationDispatcher } from "./dispatcher.js";

// `PUSH_SEND` 처리 (명세 F-ESC-01 1~4번, F-NTF-01 7번, F-NTF-02, 06장 4, 이슈 #102).
//   ① 발송기가 요청을 받음  ② 트랜잭션 하나로 알림 `SENT`와 중복 방지 키 저장  ③ 메시지 삭제
// ①과 ②를 잇는 일(키 확인·키 저장·삭제)은 `processQueueMessage`가 하고, 이 처리기는 ①과 ②의 업무 기록을 맡습니다.
// 1차 담당자와 보호자는 각자 다른 `PUSH_SEND` 메시지라, 보호자 발송이 실패해도 1차 처리는 영향을 받지 않습니다(F-ESC-01 4번).
// 확인 타이머는 여기서 등록하지 않습니다. 사건을 만드는 트랜잭션(#100)에서 이미 등록돼 있고(#103), 발송 성공 시각부터 재지 않습니다.

type DlqResultValue = (typeof DlqResult.options)[number];

export type PushSendResult =
  /** 발송기가 받았습니다. */
  | { kind: "ACCEPTED"; acceptedAt: Date; step: Step | null; incidentId: string | null }
  /** 알림이 이미 `QUEUED`가 아닙니다(발송기가 받은 뒤 `SENT`만 저장되지 못했던 메시지를 앱이 이미 `DELIVERED`·`READ`로 올린 경우 등). 다시 보내지 않고 키만 저장합니다. */
  | { kind: "ALREADY_SENT" };

export interface PushSendHandlerDeps {
  db: OutboxDatabase;
  dispatcher: NotificationDispatcher;
  logger: Logger;
  /** 발송기 응답을 기다리는 시간. `config.alert.fcm_timeout_sec` */
  dispatchTimeoutSec: number;
  /**
   * `ackToken`을 만드는 서명 키(로그인 서명 키 `AUTH_JWT_SECRET`). 있으면 받는 사람이 있는 알림마다 토큰을 만들어 해시를 저장하고 발송기에 넘깁니다(#126).
   * 없으면 토큰 없이 보내고, 앱은 로그인 상태에서만 도착·열람을 보고할 수 있습니다.
   */
  ackTokenSecret?: string;
  /**
   * 발송을 시도하는 횟수(`config.alert.send_retry_count`, 3). 이 번째 수신에서도 실패하면 알림을 `FAILED`로 기록합니다(F-ESC-04 3번, #106).
   * 메시지는 지우지 않아 SQS가 DLQ로 옮기고, DLQ 처리기가 다음 단계를 정합니다. 없으면 `FAILED`를 기록하지 않습니다(DLQ 처리기가 기록).
   */
  sendRetryCount?: number;
}

/** 발송에 실패했습니다. 던지면 `processQueueMessage`가 키를 기록하지 않고 메시지를 지우지 않습니다(다시 보이고, 3번째 수신 뒤 DLQ). */
export class PushDispatchError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "PushDispatchError";
  }
}

export class NotificationNotFoundError extends Error {
  constructor() {
    super("알림 행을 찾을 수 없습니다");
    this.name = "NotificationNotFoundError";
  }
}

/**
 * 감지 이벤트 전송 시각(`sentAt`)부터 발송기가 받은 시각까지(ms). 감지 폰 시계가 틀리면 값도 틀립니다(허용 차이 `device.clock_skew_max_sec`).
 * - 사건을 받을 때 1차 단계가 바로 시작된 사건(`step_entered_at` = `received_at`): 받은 시각 − 전송 시각.
 * - 늦게 도착한 기록이 재확인 뒤 1차를 시작한 사건(`late_by_sec`·`recheck_result`가 있음, #105): 1차를 시작시킨 것은 그 기록이고 재확인은 일부러 기다린 시간이므로,
 *   기록이 서버에 닿기까지(받은 시각 − 전송 시각)와 1차 시작부터 발송기가 받기까지(받은 시각 − 단계 시작)를 더합니다. 기다린 재확인 시간은 넣지 않습니다.
 *   이렇게 재면 새 칼럼 없이 1차를 시작시킨 기록의 전송 시각(`device_sent_at`)을 그대로 씁니다(PR #260 "남은 것").
 * - 그 밖(늦은 기록에 제때 온 낙상이 붙어 1차가 시작된 사건, 누움 확인에서 낙상 체인으로 바뀐 사건)은 `device_sent_at`이 1차를 시작시킨 이벤트의 전송 시각이 아니어서 null입니다.
 *   전송 시각이 없어도 null.
 */
export function firstNotifyLatencyMs(
  incident: { deviceSentAt: Date | null; receivedAt: Date | null; stepEnteredAt: Date | null; lateBySec?: number | null; recheckResult?: string | null },
  acceptedAt: Date,
): number | null {
  const { deviceSentAt, receivedAt, stepEnteredAt } = incident;
  if (deviceSentAt === null || receivedAt === null || stepEnteredAt === null) {
    return null;
  }
  if (stepEnteredAt.getTime() === receivedAt.getTime()) {
    return acceptedAt.getTime() - deviceSentAt.getTime();
  }
  const isStartedByRecheck = (incident.lateBySec ?? null) !== null && (incident.recheckResult ?? null) !== null;
  if (isStartedByRecheck && stepEnteredAt.getTime() > receivedAt.getTime()) {
    return receivedAt.getTime() - deviceSentAt.getTime() + (acceptedAt.getTime() - stepEnteredAt.getTime());
  }
  return null;
}

/** 안쪽 발송기의 마감을 바깥 제한시간보다 이르게 잡는 여유(ms). */
const DISPATCH_DEADLINE_MARGIN_MS = 200;

async function dispatchWithTimeout(
  dispatcher: NotificationDispatcher,
  request: Parameters<NotificationDispatcher["dispatch"]>[0],
  timeoutSec: number,
): Promise<DispatchResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<DispatchResult>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: "DISPATCH_TIMEOUT" }), timeoutSec * 1000);
  });
  const call = dispatcher.dispatch(request).catch((): DispatchResult => ({ ok: false, error: "DISPATCH_ERROR" }));
  try {
    return await Promise.race([call, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 발송 실패 뒤 다시 받기까지 쉬는 시간(F-ESC-04 1번, #106). `ProcessDeps.retryVisibilitySec`에 넘깁니다.
 * `PUSH_SEND`가 n번째 수신에서 실패하면 `alert.send_retry_delays_sec[n-1]`(2초, 5초)초 뒤 다시 보이게 하고,
 * `alert.send_retry_count`(3)번째 실패면 0초입니다. SQS는 메시지가 다시 보일 때(다음 수신) 수신 횟수를 보고 DLQ로 옮기므로,
 * 큐 가시성(30초)을 그대로 두면 DLQ 도달이 그만큼 늦어집니다(F-ESC-04의 약 7~22초를 지키지 못함).
 * 다른 메시지 종류는 `null`(큐 가시성 그대로)입니다.
 */
export function pushRetryVisibilitySec(alert: Pick<DetectionConfig["alert"], "send_retry_count" | "send_retry_delays_sec">) {
  return (message: QueueMessage, receiveCount: number): number | null => {
    if (message.type !== "PUSH_SEND") {
      return null;
    }
    if (receiveCount >= alert.send_retry_count) {
      return 0;
    }
    return alert.send_retry_delays_sec[receiveCount - 1] ?? null;
  };
}

/**
 * 알림을 `FAILED`로 기록합니다(F-ESC-04 3번). 아직 `QUEUED`인 알림만 바꾸고(조건부 업데이트), 재시도 횟수를 하나 올리고 실패 사유를 남깁니다.
 * 긴급 워커의 마지막 시도와, 워커가 기록하지 못한 채 DLQ로 온 메시지의 DLQ 처리기(#106)가 같은 함수를 씁니다. 바꿨으면 `true`.
 * 상태 이력(`notification_events`)에도 `FAILED`를 남깁니다. 출처 값에 DLQ 처리기가 없어 `WORKER`로 둡니다.
 */
export async function markNotificationFailed(db: Pick<OutboxDatabase, "update" | "insert">, input: { notificationId: string; reason: string | null; dlqResult?: DlqResultValue }): Promise<boolean> {
  const changed = await db
    .update(notifications)
    .set({
      status: "FAILED",
      retryCount: sql`${notifications.retryCount} + 1`,
      ...(input.reason !== null ? { failReason: input.reason } : {}),
      ...(input.dlqResult ? { dlqResult: input.dlqResult } : {}),
    })
    .where(and(eq(notifications.id, input.notificationId), eq(notifications.status, "QUEUED")))
    .returning({ id: notifications.id });
  if (changed.length === 0) {
    return false;
  }
  await db.insert(notificationEvents).values({ notificationId: input.notificationId, status: "FAILED", occurredAt: sql`now()`, source: "WORKER" }).onConflictDoNothing();
  return true;
}

export function createPushSendHandler(deps: PushSendHandlerDeps): MessageHandler<PushSendResult> {
  const { db, dispatcher, logger } = deps;

  return {
    async execute(message, context) {
      if (message.type !== "PUSH_SEND") {
        throw new Error("PUSH_SEND가 아닌 메시지");
      }
      const { notificationId, step, target } = message.payload;
      const [row] = await db
        .select({
          userId: notifications.userId,
          recipientDeviceId: notifications.recipientDeviceId,
          type: notifications.type,
          channel: notifications.channel,
          incidentId: notifications.incidentId,
          reportId: notifications.reportId,
          visitLogId: notifications.visitLogId,
          recipientId: notifications.recipientId,
          status: notifications.status,
          deviceSentAt: incidents.deviceSentAt,
          receivedAt: incidents.receivedAt,
          stepEnteredAt: incidents.stepEnteredAt,
          lateBySec: incidents.lateBySec,
          recheckResult: incidents.recheckResult,
          isTest: incidents.isTest,
        })
        .from(notifications)
        .leftJoin(incidents, eq(incidents.id, notifications.incidentId))
        .where(eq(notifications.id, notificationId))
        .limit(1);
      if (!row) {
        throw new NotificationNotFoundError();
      }
      const fields = { traceId: message.traceId, notificationId, ...(row.incidentId ? { incidentId: row.incidentId } : {}) };
      if (row.status !== "QUEUED") {
        // FCM이 받은 알림은 다시 보내지 않습니다(F-NTF-02 6번).
        logger.info("이미 발송된 알림이라 다시 보내지 않음", { ...fields, status: row.status });
        return { kind: "ALREADY_SENT" };
      }

      // 앱은 푸시를 받은 뒤에야 토큰을 쓰므로 해시를 발송 전에 저장합니다(같은 알림은 같은 토큰이라 다시 처리해도 같습니다).
      const ackToken = deps.ackTokenSecret !== undefined && row.userId !== null ? await issueAckToken(db, deps.ackTokenSecret, notificationId) : null;
      // 안쪽 발송기(FCM)가 바깥보다 먼저 끝나 `FCM_TIMEOUT`이 남도록, 바깥 제한시간보다 조금 이른 마감을 넘깁니다.
      const deadlineAtMs = Date.now() + Math.max(1, deps.dispatchTimeoutSec * 1000 - DISPATCH_DEADLINE_MARGIN_MS);
      const result = await dispatchWithTimeout(
        dispatcher,
        {
          notificationId,
          type: row.type,
          channel: row.channel,
          step,
          target,
          userId: row.userId,
          recipientDeviceId: row.recipientDeviceId,
          incidentId: row.incidentId,
          ...(row.channel === "GENERAL" ? { reportId: row.reportId, visitLogId: row.visitLogId, recipientId: row.recipientId } : {}),
          traceId: message.traceId,
          ackToken,
          deadlineAtMs,
        },
        deps.dispatchTimeoutSec,
      );
      if (!result.ok) {
        const reason = safeFailReason(result.error);
        // 마지막 시도(`alert.send_retry_count`번째 수신)면 `FAILED`로 기록합니다. 메시지는 지우지 않아 DLQ로 갑니다(F-ESC-04 3번).
        const isLastAttempt = deps.sendRetryCount !== undefined && context !== undefined && context.receiveCount >= deps.sendRetryCount;
        logger.warn(isLastAttempt ? "알림 발송이 마지막 시도에서도 실패해 FAILED로 기록, DLQ로 넘어감" : "알림 발송 실패, 다시 시도하게 둠", {
          ...fields,
          reason,
          target,
          ...(step !== null ? { step } : {}),
          ...(context ? { receiveCount: context.receiveCount } : {}),
        });
        try {
          if (isLastAttempt) {
            await markNotificationFailed(db, { notificationId, reason });
          } else {
            await db
              .update(notifications)
              .set({ retryCount: sql`${notifications.retryCount} + 1`, failReason: reason })
              .where(and(eq(notifications.id, notificationId), eq(notifications.status, "QUEUED")));
          }
        } catch {
          // 실패 기록을 남기지 못해도 메시지는 다시 보입니다(마지막 시도면 DLQ 처리기가 기록합니다).
        }
        throw new PushDispatchError(reason);
      }

      // 지표(#102 할 일 7, 01장 8): 감지 이벤트 전송 시각 → 발송기가 받은 시각. 1차 담당자 알림에만 잽니다.
      const latencyMs = step === 1 ? firstNotifyLatencyMs(row, result.acceptedAt) : null;
      logger.info("알림 발송기가 받음", { ...fields, target, ...(step !== null ? { step } : {}), ...(latencyMs !== null ? { firstNotifyLatencyMs: latencyMs } : {}) });
      if (latencyMs !== null) {
        // 지표 `first_notify_latency_seconds`(F-OPS-02 "감지 → 1차 알림 지연", #168). 위 로그와 같은 값입니다.
        firstNotifyLatencySeconds.observe({ test: testLabel(row.isTest) }, latencyMs / 1000);
      }
      return { kind: "ACCEPTED", acceptedAt: result.acceptedAt, step, incidentId: row.incidentId };
    },

    // 잠금 순서는 사건 → 알림입니다(#304, #309). 조치 저장·열람 보고가 사건 행을 먼저 잠그고 같은 사람의 단계 알림을 바꾸므로,
    // 여기서 알림을 먼저 잠그면 첫 발송 커밋과 겹칠 때 서로를 기다려 한쪽이 교착(`40P01`)으로 끊깁니다.
    // 사건 `UPDATE`는 단계 알림 시각이 비어 있을 때만 행을 잠그고, 이미 있으면 사건 행을 잠그지 않아 알림 행 하나만 잡으므로 어느 쪽이든 순서가 어긋나지 않습니다.
    async commit(tx, message, result) {
      if (message.type !== "PUSH_SEND" || result.kind === "ALREADY_SENT") {
        return;
      }
      const { notificationId } = message.payload;
      // 사건의 단계별 알림 시각. 처음 받은 시각만 남깁니다. 타이머의 기준이 아닙니다(마감은 단계에 들어갈 때 이미 정해짐).
      if (result.step !== null && result.incidentId !== null) {
        const column = result.step === 1 ? incidents.step1NotifiedAt : incidents.step2NotifiedAt;
        await tx
          .update(incidents)
          .set(result.step === 1 ? { step1NotifiedAt: result.acceptedAt } : { step2NotifiedAt: result.acceptedAt })
          .where(and(eq(incidents.id, result.incidentId), isNull(column)));
      }
      // 조건부 업데이트: 그 사이 앱이 `DELIVERED`·`READ`로 올렸으면 `SENT`로 되돌리지 않습니다.
      await tx
        .update(notifications)
        .set({ status: "SENT" })
        .where(and(eq(notifications.id, notificationId), eq(notifications.status, "QUEUED")));
      // 같은 상태는 처음 시각만 남깁니다(7장 `notification_events`).
      await tx
        .insert(notificationEvents)
        .values({ notificationId, status: "SENT", occurredAt: result.acceptedAt, source: "WORKER" })
        .onConflictDoNothing();
    },
  };
}
