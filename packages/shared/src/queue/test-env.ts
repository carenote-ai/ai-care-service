import pg from "pg";
import { loadConfig } from "../config/load.js";
import { migrateUp } from "../db/migrate.js";
import { createTempDatabase, TEST_DB_URL, type TempDatabase } from "../db/test-db.js";
import { createLogger } from "../logger.js";
import { startFakeSqs, type FakeSqs } from "./fake-sqs.js";
import type { QueueName } from "./constants.js";
import { createOutbox, type Outbox } from "./outbox.js";
import { createSqsClient, createSqsGateway, type SqsGateway } from "./sqs.js";
import { testDb, type TestDb } from "./test-fixtures.js";

// 큐 DB 시험의 공통 준비: 임시 DB(마이그레이션 적용), 가짜 SQS 서버, 아웃박스. `TEST_DB_URL`이 있을 때만 씁니다.

export const config = loadConfig();
export const urls = {
  EMERGENCY: "http://fake/000000000000/ai-care-emergency",
  REPORT: "http://fake/000000000000/ai-care-report",
  EMERGENCY_DLQ: "http://fake/000000000000/ai-care-emergency-dlq",
};
export { TEST_DB_URL };

export interface QueueTestEnv {
  tmp: TempDatabase;
  db: TestDb;
  fake: FakeSqs;
  gateway: SqsGateway;
  outbox: Outbox;
  logLines: string[];
  /** 같은 임시 DB에 별도 연결로 붙는 다른 프로그램(긴급 워커, DLQ 처리기 흉내)의 아웃박스 */
  another(options?: { publishQueues?: readonly QueueName[] }): { outbox: Outbox; close(): Promise<void> };
  close(): Promise<void>;
}

export async function setupQueueTestEnv(): Promise<QueueTestEnv> {
  process.env.AWS_ACCESS_KEY_ID = "local"; // 가짜 SQS용 더미 값
  process.env.AWS_SECRET_ACCESS_KEY = "local";
  const tmp = await createTempDatabase(TEST_DB_URL as string);
  await migrateUp(tmp.pool);
  const fake = await startFakeSqs();
  const client = createSqsClient({ endpoint: fake.endpoint, region: "ap-northeast-2" });
  const gateway = createSqsGateway({ client, urls, publishTimeoutSec: config.outbox.publish_timeout_sec });
  const logLines: string[] = [];
  const logger = createLogger({ service: "test", write: (line) => logLines.push(line) });
  const db = testDb(tmp.pool);
  const outbox = createOutbox({ db, sqs: gateway, config: config.outbox, logger });
  const others: pg.Pool[] = [];

  return {
    tmp,
    db,
    fake,
    gateway,
    outbox,
    logLines,
    another(options = {}) {
      const pool = new pg.Pool({ connectionString: tmp.pool.options.connectionString });
      // 정리 때 `DROP DATABASE … WITH (FORCE)`가 닫히는 중인 연결을 끊어도 시험이 실패하지 않게 합니다(#812).
      pool.on("error", () => {});
      others.push(pool);
      return {
        outbox: createOutbox({
          db: testDb(pool),
          sqs: gateway,
          config: config.outbox,
          logger,
          ...(options.publishQueues ? { publishQueues: options.publishQueues } : {}),
        }),
        close: () => pool.end(),
      };
    },
    async close() {
      client.destroy();
      await fake.close();
      await Promise.all(others.map((pool) => pool.end().catch(() => undefined)));
      await tmp.drop();
    },
  };
}
