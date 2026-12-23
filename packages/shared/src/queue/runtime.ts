import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { loadConfig } from "../config/load.js";
import type { DetectionConfig } from "../config/schema.js";
import * as schema from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import { createOutbox, type Outbox, type OutboxDatabase, type PublishExhaustedHook } from "./outbox.js";
import type { QueueName } from "./constants.js";
import { ALL_QUEUES, createSqsClient, createSqsGateway, readSqsEnv, type SqsGateway } from "./sqs.js";

/** API의 `DB_POOL_MAX`(`backend/api/src/env.ts`)와 같은 규칙입니다. 없거나 빈 문자열이면 10. */
const poolMaxSchema = z.coerce.number().int().min(1).default(10);

export interface OutboxRuntime {
  outbox: Outbox;
  sqs: SqsGateway;
  /** 아웃박스가 쓰는 DB 연결. 워커가 같은 연결을 재사용합니다. `close()`가 닫습니다. */
  db: OutboxDatabase;
  /** `db`가 쓰는 연결 묶음. 운영 알림의 중복 방지(`createPgDedupe`)처럼 SQL을 직접 부르는 곳에 넘깁니다. `close()`가 닫습니다. */
  pool: pg.Pool;
  /** 재발송을 멈추고 연결을 닫습니다. */
  close(): Promise<void>;
}

/**
 * API·긴급 워커·DLQ 처리기가 각자 부르는 기동 도우미. DB 연결, SQS 클라이언트, 아웃박스를 만들고
 * 재발송(`outbox.poll_interval_sec`마다)을 시작합니다. 필요한 환경변수는 `DB_URL`과 `SQS_*`이고,
 * 연결 풀 크기는 `DB_OUTBOX_POOL_MAX`(없으면 10)로 정합니다.
 */
export function startOutboxRuntime(options: {
  logger: Logger;
  env?: NodeJS.ProcessEnv;
  config?: DetectionConfig;
  /** 발행이 계속 실패한 행을 넘기는 곳(#103 타이머 예약 실패). API·긴급 워커·DLQ 처리기가 같은 것을 넘깁니다. */
  onPublishExhausted?: PublishExhaustedHook;
  /** 주소를 읽는(받거나 보내는) 큐. 이 큐의 주소만 필수입니다. 정하지 않으면 모든 큐입니다(지금 동작). */
  queues?: readonly QueueName[];
  /** 아웃박스가 SQS로 보내는 큐(`OutboxDeps.publishQueues`). 정하지 않으면 `queues`와 같습니다. `queues` 밖의 큐는 넣지 않습니다. */
  publishQueues?: readonly QueueName[];
}): OutboxRuntime {
  const env = options.env ?? process.env;
  const config = options.config ?? loadConfig();
  const dbUrl = env.DB_URL;
  if (!dbUrl) {
    throw new Error("환경변수를 확인해 주세요: DB_URL");
  }
  const poolMax = poolMaxSchema.safeParse(env.DB_OUTBOX_POOL_MAX || undefined);
  if (!poolMax.success) {
    throw new Error("환경변수를 확인해 주세요: DB_OUTBOX_POOL_MAX");
  }
  const queues = options.queues ?? ALL_QUEUES;
  const publishQueues = options.publishQueues ?? queues;
  if (publishQueues.some((queue) => !queues.includes(queue))) {
    throw new Error("아웃박스가 보내는 큐는 주소를 읽는 큐 안에 있어야 합니다");
  }
  const sqsEnv = readSqsEnv(env, queues);
  const pool = new pg.Pool({ connectionString: dbUrl, max: poolMax.data });
  // 연결이 끊겨도 프로세스가 죽지 않게 합니다. 재발송이 다음 주기에 다시 시도합니다.
  pool.on("error", () => undefined);
  const client = createSqsClient(sqsEnv);
  const sqs = createSqsGateway({ client, urls: sqsEnv.urls, publishTimeoutSec: config.outbox.publish_timeout_sec });
  const db = drizzle(pool, { schema });
  const outbox = createOutbox({
    db,
    sqs,
    config: config.outbox,
    logger: options.logger,
    publishQueues,
    ...(options.onPublishExhausted ? { onPublishExhausted: options.onPublishExhausted } : {}),
  });
  const republisher = outbox.startRepublisher();
  return {
    outbox,
    sqs,
    db,
    pool,
    async close() {
      await republisher.stop();
      client.destroy();
      await pool.end();
    },
  };
}
