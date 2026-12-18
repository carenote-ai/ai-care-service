import { MESSAGE_VERSIONS, QueueMessage } from "@ai-care/contracts";
import { eq } from "drizzle-orm";
import type { Logger } from "../logger.js";
import { withSpan, type SpanHandle } from "../tracing.js";
import * as schema from "../db/schema/index.js";
import type { QueueName } from "./constants.js";
import type { DbExecutor, OutboxDatabase } from "./outbox.js";
import type { ReceivedMessage, SqsGateway } from "./sqs.js";

// 메시지 처리 순서 (명세 F-NTF-01 6~9번, `010`).
//   ① 외부 호출(FCM 등)이 성공  ② 업무 기록과 중복 방지 키를 트랜잭션 하나로 저장  ③ 큐에서 삭제
// 중복 방지 키는 처리 전에 확인하고, 처리가 성공한 뒤에만 기록합니다. 발송 전에 기록하지 않습니다.

const { processedMessages } = schema;

/** 처리기가 받는 수신 정보. */
export interface MessageContext {
  /** 몇 번째로 받았는지(`ApproximateReceiveCount`, 1부터). 마지막 시도인지 판단하는 데 씁니다(F-ESC-04 3번). */
  receiveCount: number;
}

export interface MessageHandler<R, C = void> {
  /** ① 외부 호출. 던지면 실패로 봅니다(키를 기록하지 않고 메시지를 지우지 않아 다시 보입니다). */
  execute(message: QueueMessage, context?: MessageContext): Promise<R>;
  /** ② 업무 기록(예: 알림 `SENT`). 중복 방지 키와 같은 트랜잭션입니다. 던지면 둘 다 저장되지 않습니다. */
  commit(tx: DbExecutor, message: QueueMessage, result: R): Promise<C>;
  /**
   * ②가 커밋된 뒤, 메시지를 지우기 전에 부릅니다. `commit`이 돌려준 값을 받습니다(예: 같은 트랜잭션에 넣은 아웃박스 행을 바로 발행, #103).
   * 던져도 처리 결과는 바뀌지 않고 로그만 남깁니다. 이미 커밋된 일이고, 못 보낸 아웃박스 행은 재발송이 보냅니다.
   */
  afterCommit?(message: QueueMessage, committed: C): Promise<void>;
}

export type ProcessOutcome =
  /** ①②③ 모두 끝남 */
  | "PROCESSED"
  /** 이미 처리한 키라 처리하지 않고 지움 */
  | "DUPLICATE"
  /** 처리 전 확인(`shouldProcess`)에서 처리하지 않기로 해 지움 */
  | "SKIPPED"
  /** 처리 실패. 키를 기록하지 않고 메시지를 지우지 않음 */
  | "FAILED"
  /** 모르는 종류·버전·형식. 건드리지 않고 운영에 알림 */
  | "UNKNOWN";

export interface ProcessDeps<R, C = unknown> {
  db: OutboxDatabase;
  sqs: Pick<SqsGateway, "delete"> & Partial<Pick<SqsGateway, "changeVisibility">>;
  queue: QueueName;
  handler: MessageHandler<R, C>;
  logger: Logger;
  /** 처리 전 확인. `false`면 처리하지 않고 메시지를 지웁니다(예: 끝난 사건의 단계 발송). */
  shouldProcess?: (message: QueueMessage) => Promise<boolean>;
  /**
   * 모르는 메시지를 만났을 때 운영에 알리는 자리. 운영 알림(Discord)은 #80이 만들고,
   * 이 이슈는 호출 자리만 둡니다. 로그는 항상 남깁니다.
   */
  onUnknown?: (info: { queue: QueueName; sqsMessageId: string; reason: string }) => void | Promise<void>;
  /**
   * 처리에 실패한 메시지가 다시 보이기까지 쉬는 시간(초). `null`이면 큐의 가시성 타임아웃 그대로 둡니다.
   * 긴급 워커는 발송 실패(`PUSH_SEND`)에 1번째 실패 뒤 2초, 2번째 뒤 5초를 줍니다(F-ESC-04 1번, `alert.send_retry_delays_sec`, #106).
   * 세 번째 실패는 0초로 바로 다시 보이게 해, SQS가 다음 수신 때 곧바로 DLQ로 옮깁니다. `sqs.changeVisibility`가 없으면 쓰지 않습니다.
   */
  retryVisibilitySec?: (message: QueueMessage, receiveCount: number) => number | null;
}

/**
 * 받는 쪽은 옛 형식과 새 형식을 둘 다 읽습니다(회의1202 14번). `version`이 현재보다 낮으면 읽고,
 * 현재보다 높거나 종류·형식을 모르면 건드리지 않습니다. 모르는 필드는 그대로 둡니다.
 */
export function parseQueueMessage(body: string): { ok: true; message: QueueMessage } | { ok: false; reason: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return { ok: false, reason: "JSON이 아님" };
  }
  const parsed = QueueMessage.safeParse(raw);
  if (!parsed.success) {
    const type = (raw as { type?: unknown } | null)?.type;
    const known = typeof type === "string" && type in MESSAGE_VERSIONS;
    return { ok: false, reason: known ? "내용 형식이 맞지 않음" : "모르는 메시지 종류" };
  }
  if (parsed.data.version > MESSAGE_VERSIONS[parsed.data.type]) {
    return { ok: false, reason: "모르는 버전" };
  }
  return { ok: true, message: parsed.data };
}

/** 실패한 메시지가 다시 보이기까지의 시간을 바꿉니다. 바꾸지 못하면 큐의 가시성 타임아웃 뒤에 다시 보입니다(로그만 남김). */
async function delayRetry(
  deps: Pick<ProcessDeps<unknown, unknown>, "sqs" | "queue" | "logger" | "retryVisibilitySec">,
  received: ReceivedMessage,
  message: QueueMessage,
  fields: Record<string, unknown>,
): Promise<void> {
  if (!deps.retryVisibilitySec || !deps.sqs.changeVisibility) {
    return;
  }
  const visibilitySec = deps.retryVisibilitySec(message, received.receiveCount);
  if (visibilitySec === null) {
    return;
  }
  try {
    await deps.sqs.changeVisibility(deps.queue, received.receiptHandle, visibilitySec);
  } catch {
    deps.logger.warn("다시 받을 시간을 바꾸지 못함, 큐의 가시성 타임아웃 뒤에 다시 보임", { ...fields, visibilitySec });
  }
}

export async function processQueueMessage<R, C = unknown>(deps: ProcessDeps<R, C>, received: ReceivedMessage): Promise<ProcessOutcome> {
  // 긴급 워커의 핵심 구간(F-OPS-03 OpenTelemetry, #168). 계측이 꺼져 있으면 구간은 아무 일도 하지 않습니다.
  return withSpan("queue.process", { "messaging.destination.name": deps.queue }, async (span) => {
    const outcome = await processReceived(deps, received, span);
    span.setAttribute("app.outcome", outcome);
    return outcome;
  });
}

async function processReceived<R, C>(deps: ProcessDeps<R, C>, received: ReceivedMessage, span: SpanHandle): Promise<ProcessOutcome> {
  const { db, sqs, queue, handler, logger } = deps;

  const parsed = parseQueueMessage(received.body);
  if (!parsed.ok) {
    // 내용은 로그에 남기지 않습니다. 메시지는 지우지 않아 수신 횟수 3회 뒤 DLQ로 갑니다.
    logger.error("모르는 메시지를 건드리지 않고 둠", { queue, sqsMessageId: received.sqsMessageId, reason: parsed.reason });
    await deps.onUnknown?.({ queue, sqsMessageId: received.sqsMessageId, reason: parsed.reason });
    return "UNKNOWN";
  }
  const message = parsed.message;
  // 사건 ID를 따라온 traceId를 구간에도 남겨 로그와 이어 봅니다(ID만, 내용은 넣지 않음).
  span.setAttribute("app.message_type", message.type);
  span.setAttribute("app.trace_id", message.traceId);
  const fields = { queue, messageType: message.type, traceId: message.traceId, ...(message.incidentId ? { incidentId: message.incidentId } : {}) };

  const remove = async (): Promise<void> => {
    try {
      await sqs.delete(queue, received.receiptHandle);
    } catch {
      // 지우지 못해도 다시 받으면 중복 방지 키가 막습니다.
      logger.warn("메시지 삭제 실패, 다시 받으면 중복 방지 키가 막음", fields);
    }
  };

  if (deps.shouldProcess && !(await deps.shouldProcess(message))) {
    logger.info("처리하지 않고 메시지를 지움", fields);
    await remove();
    return "SKIPPED";
  }

  const done = await db
    .select({ id: processedMessages.id })
    .from(processedMessages)
    .where(eq(processedMessages.idempotencyKey, message.idempotencyKey))
    .limit(1);
  if (done.length > 0) {
    logger.info("이미 처리한 메시지라 지움", fields);
    await remove();
    return "DUPLICATE";
  }

  let result: R;
  try {
    result = await handler.execute(message, { receiveCount: received.receiveCount });
  } catch (error) {
    // 실패한 메시지의 중복 방지 키는 기록하지 않습니다.
    logger.warn("메시지 처리 실패, 키를 기록하지 않고 둠", { ...fields, receiveCount: received.receiveCount, reason: error instanceof Error ? error.name : "UNKNOWN" });
    await delayRetry(deps, received, message, fields);
    return "FAILED";
  }

  let committed: { value: C } | null = null;
  const stored = await db.transaction(async (tx) => {
    // 키를 먼저 넣고(이미 있으면 다른 처리가 끝낸 것) 업무 기록을 같은 트랜잭션에 둡니다. 하나만 저장되는 경우가 없습니다.
    const [row] = await tx
      .insert(processedMessages)
      .values({ idempotencyKey: message.idempotencyKey, messageType: message.type })
      .onConflictDoNothing({ target: processedMessages.idempotencyKey })
      .returning({ id: processedMessages.id });
    if (!row) {
      return false;
    }
    committed = { value: await handler.commit(tx, message, result) };
    return true;
  });

  if (committed !== null && handler.afterCommit) {
    try {
      await handler.afterCommit(message, (committed as { value: C }).value);
    } catch (error) {
      logger.warn("커밋 뒤 처리 실패, 업무 기록은 이미 저장됨", { ...fields, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  }
  await remove();
  logger.info(stored ? "메시지 처리 완료" : "다른 처리가 먼저 끝내 지움", fields);
  return stored ? "PROCESSED" : "DUPLICATE";
}
