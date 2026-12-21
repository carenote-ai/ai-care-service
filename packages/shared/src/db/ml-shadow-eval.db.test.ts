// Grafana 섀도 판정 대시보드용 뷰 ml_shadow_eval (명세 07장 4-9, 이슈 #1051 완료 조건). `TEST_DB_URL`이 없으면 건너뜁니다.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRecipient, createUser, testDb, type TestDb } from "../queue/test-fixtures.js";
import { loadMigrations, migrateDown, migrateUp } from "./migrate.js";
import * as schema from "./schema/index.js";
import { createTempDatabase, pgErrorCode, TEST_DB_URL, type TempDatabase } from "./test-db.js";

const MIGRATION = "202612211200_ml_shadow_eval";
const minAgo = (n: number) => new Date(Date.now() - n * 60_000);
type IncidentInsert = typeof schema.incidents.$inferInsert;

describe.skipIf(!TEST_DB_URL)("Grafana 섀도 판정 뷰 ml_shadow_eval (#1051)", () => {
  let tmp: TempDatabase;
  let db: TestDb;
  let userId: string;
  let agencyId: string;

  beforeAll(async () => {
    tmp = await createTempDatabase(TEST_DB_URL as string);
    await migrateUp(tmp.pool);
    db = testDb(tmp.pool);
    const { agency, user } = await createUser(db);
    userId = user.id;
    agencyId = agency.id;
  }, 60_000);
  afterAll(async () => {
    await tmp?.drop();
  });

  async function incident(options: { incident?: Partial<IncidentInsert>; clips?: boolean } = {}) {
    const recipient = await createRecipient(db, agencyId);
    const [cam] = await db
      .insert(schema.devices)
      .values({ recipientId: recipient.id, location: "BEDROOM", label: "안방", status: "ACTIVE", tokenId: randomUUID(), appVersion: "0.1.0" })
      .returning();
    const [row] = await db
      .insert(schema.incidents)
      .values({
        displayNo: `FALL-20261221-${randomUUID().slice(0, 8)}`,
        recipientId: recipient.id,
        type: "FALL",
        status: "ESCALATED_119",
        escalationMode: "CHAIN",
        isTest: false,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        sourceDeviceId: cam!.id,
        detectedAt: minAgo(2),
        receivedAt: minAgo(2),
        score: 71,
        ...options.incident,
      })
      .returning();
    if (options.clips !== false) {
      await db.insert(schema.incidentClips).values({
        incidentId: row!.id,
        deviceId: cam!.id,
        fps: 30,
        startAt: minAgo(2),
        frames: [{ t: 0, posture: "STANDING", lm: [[0.1, 0.2, 0, 0.9]] }],
        schemaVersion: 2,
      });
    }
    return row!;
  }

  const rowsOf = async (incidentId: string) => (await tmp.pool.query("SELECT * FROM ml_shadow_eval WHERE incident_id = $1 ORDER BY model_version", [incidentId])).rows as Record<string, unknown>[];
  const prediction = (incidentId: string, over: Partial<typeof schema.shadowPredictions.$inferInsert> = {}) => ({
    incidentId,
    modelName: "fall-filter",
    modelVersion: "7",
    fallProb: 0.81,
    predictedFall: true,
    predictedAt: new Date(),
    ...over,
  });

  async function asGrafana<T>(fn: (q: (sql: string) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<T>): Promise<T> {
    const client = await tmp.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE grafana_ro");
      return await fn((sql) => client.query(sql));
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }
  const grafanaError = (sql: string) => asGrafana((q) => pgErrorCode(q(sql)));

  it("grafana_ro는 뷰를 읽고, incidents·incident_clips 원본은 여전히 읽지 못하며 뷰에 쓰지도 못한다", async () => {
    const i = await incident();
    expect(await asGrafana(async (q) => (await q(`SELECT incident_id FROM ml_shadow_eval WHERE incident_id = '${i.id}'`)).rows)).toHaveLength(1);
    expect(await grafanaError("SELECT 1 FROM incidents LIMIT 1")).toBe("42501");
    expect(await grafanaError("SELECT 1 FROM incident_clips LIMIT 1")).toBe("42501");
    expect(await grafanaError("SELECT 1 FROM recipients LIMIT 1")).toBe("42501");
    expect(await grafanaError("DELETE FROM ml_shadow_eval")).toBeDefined();
    const grants = await tmp.pool.query("SELECT table_name, privilege_type FROM information_schema.role_table_grants WHERE grantee = 'grafana_ro' AND table_name = 'ml_shadow_eval'");
    expect(grants.rows).toEqual([{ table_name: "ml_shadow_eval", privilege_type: "SELECT" }]);
    expect(await grafanaError("SELECT 1 FROM shadow_predictions")).toBeUndefined();
  });

  it("칸 목록이 고정돼 있고 대상자·사람 ID·자유 문장·좌표 칸이 없다", async () => {
    const { rows } = await tmp.pool.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ml_shadow_eval' ORDER BY ordinal_position",
    );
    const names = rows.map((c) => c.column_name);
    expect(names).toEqual([
      "incident_id", "display_no", "detected_at", "start_type", "is_test", "is_mock", "score",
      "outcome", "false_alarm_reason", "close_method", "closed_at",
      "model_name", "model_version", "fall_prob", "predicted_fall", "predicted_at", "skip_reason",
    ]);
    const banned = /recipient|^name$|address|phone|_by$|user_id|note|memo|comment|features|clips|frames|^lm$|lat|lng/;
    expect(names.filter((n) => banned.test(n))).toEqual([]);
  });

  it("판정 없는 사건, 라벨 없는 사건도 한 줄씩 나온다", async () => {
    const noPrediction = await incident({ incident: { status: "RESOLVED", closedAt: minAgo(30), closedBy: userId, closeMethod: "VISIT", outcome: "REAL_FALL", outcomeBy: userId, outcomeAt: minAgo(30) } });
    const noLabel = await incident({ incident: { status: "NOTIFYING_1ST" } });
    await db.insert(schema.shadowPredictions).values(prediction(noLabel.id));
    const both = await incident({ incident: { status: "NOTIFYING_1ST" } });

    expect(await rowsOf(noPrediction.id)).toEqual([
      expect.objectContaining({ outcome: "REAL_FALL", close_method: "VISIT", model_name: null, fall_prob: null, predicted_fall: null, skip_reason: null }),
    ]);
    expect(await rowsOf(noLabel.id)).toEqual([
      expect.objectContaining({ outcome: null, false_alarm_reason: null, closed_at: null, model_name: "fall-filter", model_version: "7", fall_prob: 0.81, predicted_fall: true }),
    ]);
    expect(await rowsOf(both.id)).toEqual([expect.objectContaining({ outcome: null, model_name: null })]);
  });

  it("오탐 사유와 점수가 나오고, 같은 사건의 모델 버전마다 한 줄이며, 건너뛴 판정은 사유와 함께 나온다", async () => {
    const i = await incident({ incident: { status: "DISMISSED", closedAt: minAgo(5), closedBy: userId, closeMethod: "SCREEN_ONLY", outcome: "FALSE_ALARM", falseAlarmReason: "OTHER", outcomeBy: userId, outcomeAt: minAgo(5) } });
    await db.insert(schema.shadowPredictions).values([
      prediction(i.id, { modelVersion: "7" }),
      prediction(i.id, { modelVersion: "8", fallProb: null, predictedFall: null, skipReason: "LOW_FPS" }),
    ]);
    const rows = await rowsOf(i.id);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ outcome: "FALSE_ALARM", false_alarm_reason: "OTHER", score: 71, model_version: "7", skip_reason: null });
    expect(rows[1]).toMatchObject({ model_version: "8", fall_prob: null, predicted_fall: null, skip_reason: "LOW_FPS" });
  });

  it("연출·모의 사건은 is_test·is_mock으로 가르고, 클립 없는 사건과 낙상이 아닌 사건은 나오지 않는다", async () => {
    const real = await incident();
    const test = await incident({ incident: { isTest: true } });
    const mock = await incident({ incident: { isTest: true, mockFallScenario: "LYING", mockFallRequestedBy: userId } });
    expect(await rowsOf(real.id)).toEqual([expect.objectContaining({ is_test: false, is_mock: false, start_type: "FALL" })]);
    expect(await rowsOf(test.id)).toEqual([expect.objectContaining({ is_test: true, is_mock: false })]);
    expect(await rowsOf(mock.id)).toEqual([expect.objectContaining({ is_test: true, is_mock: true })]);

    const noClip = await incident({ clips: false });
    const help = await incident({ incident: { type: "HELP_REQUEST", sourceDeviceId: null } });
    const lyingConfirm = await incident({ incident: { type: "LYING_LONG", escalationMode: "CONFIRM_ONLY" } });
    for (const x of [noClip, help, lyingConfirm]) expect(await rowsOf(x.id)).toEqual([]);
    const lyingChain = await incident({ incident: { type: "LYING_LONG", escalationMode: "CHAIN" } });
    expect(await rowsOf(lyingChain.id)).toEqual([expect.objectContaining({ start_type: "LYING_TO_FALL" })]);
  });

  it("좌표 보존 기간이 지나 클립이 지워져도 판정이 있는 사건은 남고, 클립도 판정도 없는 사건은 빠진다", async () => {
    const judged = await incident({ incident: { status: "RESOLVED", closedAt: minAgo(30), closedBy: userId, closeMethod: "VISIT", outcome: "REAL_FALL", outcomeBy: userId, outcomeAt: minAgo(30) } });
    const pending = await incident();
    await db.insert(schema.shadowPredictions).values(prediction(judged.id));
    await tmp.pool.query("DELETE FROM incident_clips WHERE incident_id = ANY($1)", [[judged.id, pending.id]]);
    expect(await rowsOf(judged.id)).toEqual([expect.objectContaining({ outcome: "REAL_FALL", model_version: "7", fall_prob: 0.81 })]);
    expect(await rowsOf(pending.id)).toEqual([]);
  });

  it("기존 뷰·표의 권한은 그대로이고, 뷰는 security_invoker를 켜지 않으며, 되돌리면 이 뷰만 지워지고 다시 올려도 된다", async () => {
    expect(await grafanaError("SELECT 1 FROM ml_shadow_incidents")).toBe("42501");
    const opts = await tmp.pool.query("SELECT reloptions FROM pg_class WHERE relname = 'ml_shadow_eval'");
    expect(opts.rows[0].reloptions).toBeNull();
    const other = await createTempDatabase(TEST_DB_URL as string);
    try {
      const all = (await loadMigrations()).filter((m) => m.name <= MIGRATION);
      expect(await migrateUp(other.pool, all)).toContain(MIGRATION);
      expect(await migrateDown(other.pool, 1, all)).toEqual([MIGRATION]);
      const left = await other.pool.query("SELECT to_regclass('public.ml_shadow_eval') AS e, to_regclass('public.ml_shadow_incidents') AS s, to_regclass('public.shadow_predictions') AS t");
      expect(left.rows[0]).toEqual({ e: null, s: "ml_shadow_incidents", t: "shadow_predictions" });
      expect(await migrateUp(other.pool, all)).toEqual([MIGRATION]);
    } finally {
      await other.drop();
    }
  }, 60_000);
});
