// 중복 방지 저장소를 실제 PostgreSQL로 확인합니다 (#80). `TEST_DB_URL`이 없으면 건너뜁니다. 방법은 packages/shared/db/README.md.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { loadMigrations, migrateUp } from "../db/migrate.js";
import { createTempDatabase, TEST_DB_URL, type TempDatabase } from "../db/test-db.js";
import { createLogger } from "../logger.js";
import { createOpsAlerter, createPgDedupe, FakeOpsAlertTransport, opsAlertPolicyFromConfig } from "./index.js";

describe.skipIf(!TEST_DB_URL)("운영 알림 중복 방지: PostgreSQL", () => {
  let tmp: TempDatabase;

  beforeAll(async () => {
    tmp = await createTempDatabase(TEST_DB_URL as string);
    await migrateUp(tmp.pool, await loadMigrations());
  });
  afterAll(async () => {
    await tmp?.drop();
  });

  it("같은 키는 먼저 기록한 호출만 true이고, 동시에 네 번 불러도 true는 하나다", async () => {
    const dedupe = createPgDedupe(tmp.pool);
    const key = `OPS_ALERT:PUSH_SEND_FAILED:${randomUUID()}:PUSH_SEND:1`;
    const results = await Promise.all([dedupe.claim(key), dedupe.claim(key), dedupe.claim(key), dedupe.claim(key)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await dedupe.claim(key)).toBe(false);
    const rows = await tmp.pool.query("SELECT message_type FROM processed_messages WHERE idempotency_key = $1", [key]);
    expect(rows.rows).toEqual([{ message_type: "OPS_ALERT" }]);
  });

  it("운영 알림 함수를 서로 다른 저장소 연결 네 개로 동시에 불러도 알림은 1번 간다", async () => {
    const logger = createLogger({ service: "worker", write: () => undefined });
    const fake = new FakeOpsAlertTransport(logger);
    const policy = opsAlertPolicyFromConfig(loadConfig());
    const incidentId = randomUUID();
    const senders = Array.from({ length: 4 }, () =>
      createOpsAlerter({ transport: fake, dedupe: createPgDedupe(tmp.pool), logger, policy, sleep: () => Promise.resolve() }),
    );
    const results = await Promise.all(
      senders.map((send) => send({ kind: "DLQ_MESSAGE_HANDLED", subjectId: incidentId, messageType: "PUSH_SEND", stage: 1, reason: "DLQ_RECEIVED" })),
    );
    expect(results.filter((r) => r.status === "SENT")).toHaveLength(1);
    expect(fake.sent).toHaveLength(1);
  });
});
