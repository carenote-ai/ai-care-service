import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { loadConfig } from "../config/load.js";
import type { DetectionConfig } from "../config/schema.js";
import * as schema from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import { createOutbox, type Outbox, type OutboxDatabase } from "./outbox.js";
import { createSqsClient, createSqsGateway, readSqsEnv, type SqsGateway } from "./sqs.js";

export interface OutboxRuntime {
  outbox: Outbox;
  sqs: SqsGateway;
  /** 아웃박스가 쓰는 DB 연결. 워커가 같은 연결을 재사용합니다. `close()`가 닫습니다. */
  db: OutboxDatabase;
  /** 재발송을 멈추고 연결을 닫습니다. */
  close(): Promise<void>;
}

/**
 * API·긴급 워커·DLQ 처리기가 각자 부르는 기동 도우미. DB 연결, SQS 클라이언트, 아웃박스를 만들고
 * 재발송(`outbox.poll_interval_sec`마다)을 시작합니다. 필요한 환경변수는 `DB_URL`과 `SQS_*`입니다.
 */
export function startOutboxRuntime(options: {
  logger: Logger;
  env?: NodeJS.ProcessEnv;
  config?: DetectionConfig;
}): OutboxRuntime {
  const env = options.env ?? process.env;
  const config = options.config ?? loadConfig();
  const dbUrl = env.DB_URL;
  if (!dbUrl) {
    throw new Error("환경변수를 확인해 주세요: DB_URL");
  }
  const sqsEnv = readSqsEnv(env);
  const pool = new pg.Pool({ connectionString: dbUrl });
  // 연결이 끊겨도 프로세스가 죽지 않게 합니다. 재발송이 다음 주기에 다시 시도합니다.
  pool.on("error", () => undefined);
  const client = createSqsClient(sqsEnv);
  const sqs = createSqsGateway({ client, urls: sqsEnv.urls, publishTimeoutSec: config.outbox.publish_timeout_sec });
  const db = drizzle(pool, { schema });
  const outbox = createOutbox({ db, sqs, config: config.outbox, logger: options.logger });
  const republisher = outbox.startRepublisher();
  return {
    outbox,
    sqs,
    db,
    async close() {
      await republisher.stop();
      client.destroy();
      await pool.end();
    },
  };
}
