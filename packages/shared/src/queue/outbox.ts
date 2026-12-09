import { QueueMessage } from "@ai-care/contracts";
import { and, asc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { DetectionConfig } from "../config/schema.js";
import * as schema from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import { assertQueueAccepts } from "./envelope.js";
import { REPUBLISH_BATCH_SIZE, type QueueName } from "./constants.js";
import { ALL_QUEUES, type SqsGateway } from "./sqs.js";

// 아웃박스 (명세 F-NTF-01 1~3번). 상태 변경과 보낼 메시지를 같은 트랜잭션으로 저장하고,
// 커밋 직후 SQS로 보내며, 못 보낸 행은 재발송이 다시 보냅니다.

const { outboxMessages } = schema;

export type OutboxDatabase = NodePgDatabase<typeof schema>;
/** DB 연결과 트랜잭션이 함께 만족하는 모양. 아웃박스 함수는 호출한 쪽의 트랜잭션을 그대로 받습니다. */
export type DbExecutor = Pick<OutboxDatabase, "select" | "insert" | "update" | "execute">;
type OutboxRow = typeof outboxMessages.$inferSelect;

export interface EnqueueInput {
  queue: QueueName;
  message: QueueMessage;
  delaySec?: number;
}

/** 호출한 쪽 트랜잭션 안에서 아웃박스 행을 만드는 도구. 커밋한 뒤 `pendingIds`를 `publishNow`에 넘깁니다. */
export interface OutboxContext {
  readonly tx: DbExecutor;
  enqueue(input: EnqueueInput): Promise<{ id: string }>;
  readonly pendingIds: readonly string[];
}

/** 이미 열린 트랜잭션에 아웃박스 행을 만듭니다. 상태 변경과 같은 트랜잭션에서 부릅니다. */
export function createOutboxContext(tx: DbExecutor): OutboxContext {
  const pendingIds: string[] = [];
  return {
    tx,
    pendingIds,
    async enqueue({ queue, message, delaySec = 0 }) {
      assertQueueAccepts(queue, message.type, delaySec);
      const [row] = await tx
        .insert(outboxMessages)
        .values({ queue, messageType: message.type, envelope: message, delaySec })
        .returning({ id: outboxMessages.id });
      if (!row) {
        throw new Error("아웃박스 행을 만들지 못했습니다");
      }
      pendingIds.push(row.id);
      return { id: row.id };
    },
  };
}

/**
 * 한 행의 발행이 `maxAttempts`번 연속 실패했을 때 부르는 함수(명세 F-ESC-02 7번, 이슈 #103 할 일 5).
 * 횟수는 아웃박스 행(`publish_attempts`)에 세고, 정확히 `maxAttempts`번째 실패에서 한 번만 부릅니다. 행은 그대로 남아 재발송이 계속 보냅니다.
 * 넘김 함수는 `@ai-care/shared/escalation`의 `createTimerScheduleFailureHook`이고, API·긴급 워커·DLQ 처리기가 같은 것을 넘깁니다.
 */
export interface PublishExhaustedHook {
  /** `alert.send_retry_count` */
  maxAttempts: number;
  /** 던지지 않는 편이 좋지만, 던져도 아웃박스가 로그만 남깁니다. 자기 일은 넘겨받은 `outbox`로 새 트랜잭션에서 합니다. */
  handle(message: QueueMessage, outbox: Outbox): Promise<void>;
}

export interface OutboxDeps {
  db: OutboxDatabase;
  sqs: Pick<SqsGateway, "send">;
  /** `loadConfig().outbox` */
  config: DetectionConfig["outbox"];
  logger: Logger;
  /** 발행이 계속 실패한 행을 넘기는 곳. 없으면 재발송만 계속합니다. */
  onPublishExhausted?: PublishExhaustedHook;
  /**
   * 이 프로그램이 SQS로 보내는 큐. 정하지 않으면 모든 큐입니다(API, 지금 동작). 긴급 워커·DLQ 처리기는 긴급 큐만 보냅니다(#357·#395).
   * 다른 큐의 행은 만들 수는 있지만 보내지 않고, 그 큐에 보낼 권한이 있는 프로그램(API 등)의 재발송에 맡깁니다.
   * 권한 없는 큐로 보내다 실패하면 발행 실패 횟수가 쌓여 `onPublishExhausted`(다음 단계 넘김)가 잘못 불리므로 아예 집지 않습니다.
   * 빈 목록이면 아무것도 보내지 않고 재발송도 돌리지 않습니다.
   */
  publishQueues?: readonly QueueName[];
}

export interface RepublishResult {
  attempted: number;
  published: number;
}

export interface Outbox {
  /** 트랜잭션 하나로 일을 하고, 커밋하면 만들어진 아웃박스 행을 바로 SQS로 보냅니다. 발행 실패는 던지지 않고 재발송에 맡깁니다. */
  transaction<T>(work: (ctx: OutboxContext) => Promise<T>): Promise<T>;
  /** 커밋한 뒤 행을 SQS로 보냅니다. 호출한 쪽이 직접 트랜잭션을 관리할 때 씁니다. 던지지 않습니다. */
  publishNow(ids: readonly string[]): Promise<void>;
  /** 못 보낸 행 가운데 만든 지 `republish_after_sec`가 넘은 것만 집어 한 번 보냅니다. */
  republishDue(): Promise<RepublishResult>;
  /** `poll_interval_sec`마다 `republishDue`를 돌립니다. */
  startRepublisher(): { stop(): Promise<void> };
}

/** 오류의 종류만 남깁니다. 메시지 문장에는 주소·키가 섞일 수 있어 적지 않습니다. */
function failureReason(error: unknown): string {
  if (error instanceof Error) {
    return error.name === "TimeoutError" || error.name === "AbortError" ? "PUBLISH_TIMEOUT" : error.name;
  }
  return "UNKNOWN";
}

export function createOutbox(deps: OutboxDeps): Outbox {
  const { db, sqs, config, logger, onPublishExhausted } = deps;
  const publishQueues = [...(deps.publishQueues ?? ALL_QUEUES)];

  // 첫 발행이 끝나기 전에 재발송이 같은 행을 다시 집으면 같은 메시지가 2통이 됩니다(명세 F-NTF-01 2번).
  if (!(config.publish_timeout_sec < config.republish_after_sec)) {
    throw new Error("outbox.publish_timeout_sec는 outbox.republish_after_sec보다 짧아야 합니다");
  }

  /** SQS로 한 행을 보내고 결과를 DB에 적습니다. 같은 연결에서 여러 쿼리를 동시에 보내지 않으려고 `sendRows`가 순서대로 부릅니다. */
  async function recordResult(executor: DbExecutor, row: OutboxRow, failure: string | null, exhausted: OutboxRow[]): Promise<boolean> {
    const fields = { outboxId: row.id, messageType: row.messageType, ...traceFields(row) };
    if (failure !== null) {
      logger.warn("SQS 발행 실패, 재발송이 다시 보냄", { ...fields, reason: failure });
      const counted = await executor
        .update(outboxMessages)
        .set({ publishAttempts: sql`${outboxMessages.publishAttempts} + 1`, lastError: failure })
        .where(and(eq(outboxMessages.id, row.id), isNull(outboxMessages.publishedAt)))
        .returning({ publishAttempts: outboxMessages.publishAttempts });
      if (onPublishExhausted && counted[0]?.publishAttempts === onPublishExhausted.maxAttempts) {
        exhausted.push(row);
      }
      return false;
    }
    // 이미 다른 곳이 보냄으로 표시했으면 바꾸지 않습니다.
    await executor
      .update(outboxMessages)
      .set({ publishedAt: sql`now()`, publishAttempts: sql`${outboxMessages.publishAttempts} + 1`, lastError: null })
      .where(and(eq(outboxMessages.id, row.id), isNull(outboxMessages.publishedAt)));
    logger.info("SQS 발행", { ...fields, attempts: row.publishAttempts + 1 });
    return true;
  }

  /** 행들을 동시에 SQS로 보내고(각각 발행 제한시간 안에), 결과는 DB에 순서대로 적습니다. 정한 횟수만큼 실패한 행은 `exhausted`에 넣습니다. */
  async function sendRows(executor: DbExecutor, rows: readonly OutboxRow[], exhausted: OutboxRow[]): Promise<boolean[]> {
    const failures = await Promise.all(
      rows.map(async (row) => {
        try {
          await sqs.send(row.queue as QueueName, JSON.stringify(row.envelope), { delaySec: row.delaySec });
          return null;
        } catch (error) {
          return failureReason(error);
        }
      }),
    );
    const results: boolean[] = [];
    for (const [index, row] of rows.entries()) {
      results.push(await recordResult(executor, row, failures[index] ?? null, exhausted));
    }
    return results;
  }

  /** 발행이 정한 횟수만큼 실패한 행을 넘김 함수에 넘깁니다. 행을 잠근 트랜잭션이 끝난 뒤에 부릅니다. 던지지 않습니다. */
  async function handOver(rows: readonly OutboxRow[]): Promise<void> {
    if (!onPublishExhausted) {
      return;
    }
    for (const row of rows) {
      const fields = { outboxId: row.id, messageType: row.messageType, ...traceFields(row) };
      const parsed = QueueMessage.safeParse(row.envelope);
      if (!parsed.success) {
        logger.error("발행이 계속 실패한 행의 형식이 맞지 않아 넘기지 못함", fields);
        continue;
      }
      logger.warn("발행이 정한 횟수만큼 실패해 넘김 함수를 부름", { ...fields, attempts: onPublishExhausted.maxAttempts });
      try {
        await onPublishExhausted.handle(parsed.data, outbox);
      } catch (error) {
        logger.error("발행 실패 넘김 함수가 실패함", { ...fields, reason: failureReason(error) });
      }
    }
  }

  async function publishNow(ids: readonly string[]): Promise<void> {
    if (ids.length === 0 || publishQueues.length === 0) {
      return;
    }
    const exhausted: OutboxRow[] = [];
    try {
      const rows = await db
        .select()
        .from(outboxMessages)
        .where(and(inArray(outboxMessages.id, [...ids]), isNull(outboxMessages.publishedAt), inArray(outboxMessages.queue, publishQueues)));
      await sendRows(db, rows, exhausted);
    } catch (error) {
      // 발행 도중 DB 오류가 나도 행은 남아 있어 재발송이 보냅니다.
      logger.error("커밋 직후 발행을 마치지 못함, 재발송이 이어서 보냄", { reason: failureReason(error) });
    }
    await handOver(exhausted);
  }

  async function republishDue(): Promise<RepublishResult> {
    if (publishQueues.length === 0) {
      return { attempted: 0, published: 0 };
    }
    const exhausted: OutboxRow[] = [];
    const result = await db.transaction(async (tx) => {
      // 여러 프로그램(API·긴급 워커·DLQ 처리기)이 같은 행을 함께 집지 않게 행을 잠급니다.
      // 이미 다른 곳이 잠근 행은 건너뛰고(SKIP LOCKED), 프로그램이 죽으면 잠금은 저절로 풀립니다.
      // "만든 지 N초"는 DB 시각(now())으로 잽니다(기기·프로그램 시각을 믿지 않음).
      const rows = await tx
        .select()
        .from(outboxMessages)
        .where(
          and(
            isNull(outboxMessages.publishedAt),
            inArray(outboxMessages.queue, publishQueues),
            lte(outboxMessages.createdAt, sql`now() - (${config.republish_after_sec}::double precision * interval '1 second')`),
          ),
        )
        .orderBy(asc(outboxMessages.createdAt))
        .limit(REPUBLISH_BATCH_SIZE)
        .for("update", { skipLocked: true });
      const results = await sendRows(tx, rows, exhausted);
      return { attempted: rows.length, published: results.filter(Boolean).length };
    });
    await handOver(exhausted);
    return result;
  }

  const outbox: Outbox = {
    async transaction(work) {
      let ctx: OutboxContext | undefined;
      const value = await db.transaction(async (tx) => {
        ctx = createOutboxContext(tx);
        return work(ctx);
      });
      await publishNow(ctx?.pendingIds ?? []);
      return value;
    },
    publishNow,
    republishDue,
    startRepublisher() {
      if (publishQueues.length === 0) {
        return { stop: async () => undefined };
      }
      let stopped = false;
      let timer: NodeJS.Timeout | undefined;
      let running: Promise<void> = Promise.resolve();

      const tick = async (): Promise<void> => {
        try {
          // 밀린 행이 한 번에 다 못 나갔고 모두 성공했으면 바로 이어서 보냅니다.
          for (;;) {
            const result = await republishDue();
            if (stopped || result.attempted < REPUBLISH_BATCH_SIZE || result.published < result.attempted) {
              break;
            }
          }
        } catch (error) {
          logger.error("아웃박스 재발송 실패", { reason: failureReason(error) });
        }
        if (!stopped) {
          timer = setTimeout(() => {
            running = tick();
          }, config.poll_interval_sec * 1000);
        }
      };
      running = tick();

      return {
        async stop() {
          stopped = true;
          if (timer) {
            clearTimeout(timer);
          }
          await running;
        },
      };
    },
  };
  return outbox;
}

function traceFields(row: OutboxRow): { traceId?: string; incidentId?: string } {
  const envelope = row.envelope as { traceId?: unknown; incidentId?: unknown };
  return {
    ...(typeof envelope.traceId === "string" ? { traceId: envelope.traceId } : {}),
    ...(typeof envelope.incidentId === "string" ? { incidentId: envelope.incidentId } : {}),
  };
}
