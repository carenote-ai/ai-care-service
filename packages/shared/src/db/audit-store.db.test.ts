// 감사 로그 저장소를 실제 PostgreSQL로 확인합니다 (#81). `TEST_DB_URL`이 없으면 건너뜁니다.
// 실행 방법은 packages/shared/db/README.md.
import { randomUUID } from "node:crypto";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuditLog, importFallbackLines, withEmergencyAudit } from "../audit/index.js";
import { createLogger } from "../logger.js";
import { createAuditStore } from "./audit-store.js";
import { migrateUp } from "./migrate.js";
import * as schema from "./schema/index.js";
import { createTempDatabase, pgErrorCode, TEST_DB_URL, type TempDatabase } from "./test-db.js";

describe.skipIf(!TEST_DB_URL)("감사 로그 저장소 (명세 02 F-OPS-05)", () => {
  let tmp: TempDatabase;
  let db: NodePgDatabase<typeof schema>;

  beforeAll(async () => {
    tmp = await createTempDatabase(TEST_DB_URL as string);
    await migrateUp(tmp.pool);
    db = drizzle(tmp.pool, { schema });
  });
  afterAll(async () => {
    await tmp?.drop();
  });

  const rows = () => db.select().from(schema.auditLogs);
  const makeAudit = () => createAuditLog({ store: createAuditStore(db) });

  it("일괄 기록 3건이 감사 로그 3줄이 된다", async () => {
    const before = (await rows()).length;
    const actorId = randomUUID();
    await makeAudit().recordMany(
      [randomUUID(), randomUUID(), randomUUID()].map((targetId) => ({
        action: "REPORT_APPROVED" as const,
        actor: { type: "USER" as const, id: actorId },
        targetId,
        result: "SUCCESS" as const,
        detail: { batchId: randomUUID() },
      })),
    );
    expect((await rows()).length - before).toBe(3);
  });

  it("같은 event_id를 두 번 넣어도 1줄이고 오류가 나지 않는다", async () => {
    const before = (await rows()).length;
    const audit = makeAudit();
    const entry = { action: "REPORT_VIEWED" as const, actor: { type: "SYSTEM" as const }, targetId: randomUUID(), result: "SUCCESS" as const, eventId: randomUUID() };
    expect((await audit.record(entry)).inserted).toBe(true);
    expect((await audit.record(entry)).inserted).toBe(false);
    expect((await rows()).length - before).toBe(1);
  });

  it("저장한 줄은 DB 트리거 때문에 고치거나 지울 수 없다", async () => {
    const audit = makeAudit();
    const { eventId } = await audit.record({ action: "REPORT_VIEWED", actor: { type: "SYSTEM" }, targetId: randomUUID(), result: "SUCCESS" });
    expect(await pgErrorCode(tmp.pool.query("UPDATE audit_logs SET result = 'FAILURE' WHERE event_id = $1", [eventId]))).toBeDefined();
    expect(await pgErrorCode(tmp.pool.query("DELETE FROM audit_logs WHERE event_id = $1", [eventId]))).toBeDefined();
  });

  it("DB를 막은 채 비상 기록 감싸기를 부르면 결과가 돌아오고 AUDIT_FALLBACK이 남으며, 옮기면 1줄이고 두 번 옮겨도 1줄이다", async () => {
    // 닫은 연결 풀로 "감사 로그 저장이 안 되는 상태"를 만듭니다.
    const deadPool = new (await import("pg")).default.Pool({ connectionString: "postgres://nobody:none@127.0.0.1:1/none" });
    deadPool.on("error", () => undefined);
    const deadAudit = createAuditLog({ store: createAuditStore(drizzle(deadPool, { schema })) });
    const lines: string[] = [];
    const logger = createLogger({ service: "test", write: (l) => void lines.push(l) });
    const targetId = randomUUID();
    const actorId = randomUUID();

    const shown = await withEmergencyAudit({
      audit: deadAudit,
      logger,
      entry: { action: "INCIDENT_ADDRESS_VIEWED", actor: { type: "USER", id: actorId }, targetId },
      timeoutMs: 2000, // 시험용 값. 운영 값은 설정에서 옵니다.
      authorize: () => undefined,
      run: () => "보여 줄 값",
    });
    await deadPool.end();
    expect(shown).toBe("보여 줄 값");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ msg: "AUDIT_FALLBACK", action: "INCIDENT_ADDRESS_VIEWED", targetId });

    const audit = makeAudit();
    const before = (await rows()).length;
    expect((await importFallbackLines(lines, audit)).inserted).toBe(1);
    expect((await importFallbackLines(lines, audit)).inserted).toBe(0);
    expect((await rows()).length - before).toBe(1);
    const moved = (await rows()).find((r) => r.targetId === targetId);
    expect(moved).toMatchObject({ actorType: "USER", actorId, action: "INCIDENT_ADDRESS_VIEWED", targetType: "INCIDENT", result: "SUCCESS" });
    expect(moved?.detail).toMatchObject({ lateRecorded: true });
  });
});
