import { idempotencyKey, QueueMessage } from "@ai-care/contracts";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/load.js";
import { migrateUp } from "../db/migrate.js";
import { createTempDatabase, TEST_DB_URL, type TempDatabase } from "../db/test-db.js";
import * as schema from "../db/schema/index.js";
import { createLogger } from "../logger.js";
import { processQueueMessage } from "./consumer.js";
import { createEnvelope } from "./envelope.js";
import { createOutbox } from "./outbox.js";
import { createSqsClient, createSqsGateway, readSqsEnv } from "./sqs.js";

// 로컬 큐(ElasticMQ, `infra/local/compose.yaml`)로 한 바퀴 돌려 봅니다. `TEST_DB_URL`과 `TEST_SQS_ENV_FILE`(compose의 접속 값)이 있을 때만 돕니다.
//   TEST_SQS_ENV_FILE=infra/local/.env.example TEST_DB_URL=… pnpm --filter @ai-care/shared test
const envFile = process.env.TEST_SQS_ENV_FILE;

describe.skipIf(!TEST_DB_URL || !envFile)("로컬 큐(ElasticMQ) 한 바퀴", () => {
  let tmp: TempDatabase;
  let pool: pg.Pool;

  beforeAll(async () => {
    tmp = await createTempDatabase(TEST_DB_URL as string);
    pool = tmp.pool;
    await migrateUp(pool);
  });
  afterAll(async () => {
    await tmp?.drop();
  });

  it("아웃박스에서 긴급 큐로 발행하고, 받아서 처리하고, 지운다", async () => {
    const { loadEnvFile } = await import("node:process");
    loadEnvFile(envFile as string);
    const sqsEnv = readSqsEnv();
    const config = loadConfig();
    const client = createSqsClient(sqsEnv);
    const gateway = createSqsGateway({ client, urls: sqsEnv.urls, publishTimeoutSec: config.outbox.publish_timeout_sec });
    const logger = createLogger({ service: "test", write: () => undefined });
    const db = drizzle(pool, { schema });
    const outbox = createOutbox({ db, sqs: gateway, config: config.outbox, logger });

    const incidentId = randomUUID();
    const message = createEnvelope({
      type: "INCIDENT_CLOSED",
      idempotencyKey: idempotencyKey.incidentClosed(incidentId),
      traceId: randomUUID(),
      payload: { incidentId },
    });
    await outbox.transaction((ctx) => ctx.enqueue({ queue: "EMERGENCY", message }));

    // 같은 큐에 남은 다른 시험 메시지는 건드리지 않고 우리 메시지만 찾습니다.
    let mine;
    for (let i = 0; i < 3 && !mine; i += 1) {
      const got = await gateway.receive("EMERGENCY", 10);
      mine = got.find((m) => (JSON.parse(m.body) as { messageId?: string }).messageId === message.messageId);
    }
    expect(mine).toBeDefined();
    expect(QueueMessage.parse(JSON.parse(mine!.body)).idempotencyKey).toBe(message.idempotencyKey);

    const outcome = await processQueueMessage(
      {
        db,
        sqs: gateway,
        queue: "EMERGENCY",
        logger,
        handler: { execute: async () => null, commit: async () => undefined },
      },
      mine!,
    );
    expect(outcome).toBe("PROCESSED");
    client.destroy();
  }, 60_000);
});
