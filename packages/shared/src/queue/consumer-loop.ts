import type { MessageType } from "@ai-care/contracts";
import { processQueueMessage, type MessageHandler, type ProcessDeps, type ProcessOutcome } from "./consumer.js";
import type { SqsGateway } from "./sqs.js";

// 워커가 큐를 읽는 반복 (명세 F-NTF-01, 인프라 3.8). 롱 폴링으로 받아 메시지마다 `processQueueMessage`로 처리합니다.
// 메시지 하나가 실패해도 같이 받은 다른 메시지의 처리는 이어집니다(보호자 발송 실패가 1차 발송을 막지 않도록).
// 처리하지 못한 메시지는 지우지 않으므로 가시성 타임아웃 뒤 다시 보이고, 3번째 수신 뒤 DLQ로 갑니다.

export type HandlerRegistry = { [T in MessageType]?: MessageHandler<unknown, unknown> };

/** 메시지 종류에 맞는 처리기를 골라 부르는 처리기. 등록하지 않은 종류는 실패로 두어 메시지를 지우지 않습니다(뒤 이슈가 처리기를 더함). */
export function createHandlerRegistry(registry: HandlerRegistry): MessageHandler<unknown, unknown> {
  const find = (type: MessageType): MessageHandler<unknown, unknown> => {
    const handler = registry[type];
    if (!handler) {
      throw new UnhandledMessageTypeError();
    }
    return handler;
  };
  return {
    execute: (message, context) => find(message.type).execute(message, context),
    commit: (tx, message, result) => find(message.type).commit(tx, message, result),
    afterCommit: async (message, committed) => {
      await find(message.type).afterCommit?.(message, committed);
    },
  };
}

export class UnhandledMessageTypeError extends Error {
  constructor() {
    super("이 워커에 처리기가 없는 메시지 종류");
    this.name = "UnhandledMessageTypeError";
  }
}

export interface ConsumerLoopDeps<R, C = unknown> extends ProcessDeps<R, C> {
  sqs: Pick<SqsGateway, "receive" | "delete"> & Partial<Pick<SqsGateway, "changeVisibility">>;
  /** 한 번에 받는 수(최대 10, SQS 한도). 기본 10 */
  batchSize?: number;
  /** 받기 자체가 실패했을 때 쉬는 시간(ms). 기본 1000 */
  errorDelayMs?: number;
}

/** 한 번 받아 처리합니다. 메시지마다 결과를 돌려줍니다. 처리 중 던져진 오류는 로그만 남기고 `FAILED`로 셉니다. */
export async function pollQueueOnce<R, C = unknown>(deps: ConsumerLoopDeps<R, C>): Promise<ProcessOutcome[]> {
  const received = await deps.sqs.receive(deps.queue, deps.batchSize ?? 10);
  return Promise.all(
    received.map(async (message): Promise<ProcessOutcome> => {
      try {
        return await processQueueMessage(deps, message);
      } catch (error) {
        // 업무 기록 저장이 실패한 경우 등. 키도 저장되지 않았으므로 메시지가 다시 보이면 처음부터 처리합니다.
        deps.logger.error("메시지 처리 중 오류, 지우지 않고 둠", {
          queue: deps.queue,
          sqsMessageId: message.sqsMessageId,
          reason: error instanceof Error ? error.name : "UNKNOWN",
        });
        return "FAILED";
      }
    }),
  );
}

export interface QueueConsumer {
  /** 새로 받기를 멈춥니다. 받는 중이던 요청은 `timeoutMs`까지만 기다립니다(롱 폴링은 최대 20초). 못 끝낸 메시지는 지워지지 않아 다시 보입니다. */
  stop(options?: { timeoutMs?: number }): Promise<void>;
}

export function startQueueConsumer<R, C = unknown>(deps: ConsumerLoopDeps<R, C>): QueueConsumer {
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      try {
        await pollQueueOnce(deps);
      } catch (error) {
        deps.logger.error("큐에서 받지 못함, 잠시 쉬고 다시 받음", { queue: deps.queue, reason: error instanceof Error ? error.name : "UNKNOWN" });
        await new Promise((resolve) => setTimeout(resolve, deps.errorDelayMs ?? 1000));
      }
    }
  })();
  return {
    async stop(options = {}) {
      stopped = true;
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, options.timeoutMs ?? 5000);
      });
      try {
        await Promise.race([loop, limit]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
