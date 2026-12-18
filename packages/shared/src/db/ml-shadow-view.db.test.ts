// 섀도 판정 표 shadow_predictions와 판정용 뷰 ml_shadow_incidents (명세 08 F-AI-03, 07장 4-9, 이슈 #203 완료 조건).
// 다른 이슈의 API는 부르지 않고, 그 결과로 남는 DB 행을 직접 넣어 확인합니다. `TEST_DB_URL`이 없으면 건너뜁니다.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRecipient, createUser, testDb, type TestDb } from "../queue/test-fixtures.js";
import { loadMigrations, migrateDown, migrateUp } from "./migrate.js";
import * as schema from "./schema/index.js";
import { createTempDatabase, pgErrorCode, TEST_DB_URL, type TempDatabase } from "./test-db.js";

const MIGRATION = "202612171600_shadow_predictions";
const minAgo = (n: number) => new Date(Date.now() - n * 60_000);
type IncidentInsert = typeof schema.incidents.$inferInsert;

describe.skipIf(!TEST_DB_URL)("섀도 판정 표와 판정용 뷰 (#203)", () => {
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

  async function newRecipient() {
    const recipient = await createRecipient(db, agencyId);
    const [cam] = await db
      .insert(schema.devices)
      .values({ recipientId: recipient.id, location: "BEDROOM", label: "안방", status: "ACTIVE", tokenId: randomUUID(), appVersion: "0.1.0" })
      .returning();
    return { recipientId: recipient.id, cam: cam! };
  }

  /** 진행 중인 낙상 사건 하나. 기본은 결과 분류도 종료도 없고 클립이 한 개입니다. */
  async function incident(r: Awaited<ReturnType<typeof newRecipient>>, options: { incident?: Partial<IncidentInsert>; clips?: boolean } = {}) {
    const [row] = await db
      .insert(schema.incidents)
      .values({
        displayNo: `FALL-20261217-${randomUUID().slice(0, 8)}`,
        recipientId: r.recipientId,
        type: "FALL",
        status: "ESCALATED_119",
        escalationMode: "CHAIN",
        isTest: false,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        sourceDeviceId: r.cam.id,
        detectedAt: minAgo(2),
        receivedAt: minAgo(2),
        ...options.incident,
      })
      .returning();
    if (options.clips !== false) {
      await db.insert(schema.incidentClips).values({
        incidentId: row!.id,
        deviceId: r.cam.id,
        fps: 30,
        startAt: minAgo(2),
        frames: [{ t: 0, posture: "STANDING", lm: [[0.1, 0.2, 0, 0.9]] }],
        schemaVersion: 2,
      });
    }
    return row!;
  }

  const viewRow = async (incidentId: string) => (await tmp.pool.query("SELECT * FROM ml_shadow_incidents WHERE incident_id = $1", [incidentId])).rows[0] as Record<string, unknown> | undefined;

  async function asRole<T>(role: "ml_job" | "grafana_ro", fn: (q: (sql: string) => Promise<unknown>) => Promise<T>): Promise<T> {
    const client = await tmp.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL ROLE ${role}`);
      return await fn((sql) => client.query(sql));
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }
  const asRoleError = (role: "ml_job" | "grafana_ro", sql: string) => asRole(role, (q) => pgErrorCode(q(sql)));

  const prediction = (incidentId: string, over: Partial<typeof schema.shadowPredictions.$inferInsert> = {}) => ({
    incidentId,
    modelName: "fall-filter",
    modelVersion: "7",
    fallProb: 0.81,
    predictedFall: true,
    predictedAt: new Date(),
    ...over,
  });

  it("같은 사건을 같은 모델 버전으로 두 번 넣으면 유일 제약이 막고, 버전이나 모델이 다르면 들어간다", async () => {
    const r = await newRecipient();
    const i = await incident(r);
    await db.insert(schema.shadowPredictions).values(prediction(i.id));
    expect(await pgErrorCode(tmp.pool.query("INSERT INTO shadow_predictions (incident_id, model_name, model_version, fall_prob, predicted_fall, predicted_at) VALUES ($1, 'fall-filter', '7', 0.2, false, now())", [i.id]))).toBe("23505");
    await db.insert(schema.shadowPredictions).values([prediction(i.id, { modelVersion: "8" }), prediction(i.id, { modelName: "other" })]);
    expect((await tmp.pool.query("SELECT 1 FROM shadow_predictions WHERE incident_id = $1", [i.id])).rowCount).toBe(3);
  });

  it("낙상 확률은 0~1이고 없는 사건에는 넣을 수 없다", async () => {
    const r = await newRecipient();
    const i = await incident(r);
    expect(await pgErrorCode(tmp.pool.query("INSERT INTO shadow_predictions (incident_id, model_name, model_version, fall_prob, predicted_fall, predicted_at) VALUES ($1, 'm', '1', 1.2, true, now())", [i.id]))).toBe("23514");
    expect(await pgErrorCode(tmp.pool.query("INSERT INTO shadow_predictions (incident_id, model_name, model_version, fall_prob, predicted_fall, predicted_at) VALUES ($1, 'm', '1', 0.5, true, now())", [randomUUID()]))).toBe("23503");
  });

  describe("건너뛴 사건 기록 (#875)", () => {
    const SKIP = "202612171800_shadow_predictions_skip_reason";
    const insertSql = (cols: string, vals: string) => `INSERT INTO shadow_predictions (incident_id, model_name, model_version, ${cols}, predicted_at) VALUES ($1, 'fall-filter', '7', ${vals}, now())`;

    it("skip_reason만 있고 fall_prob·predicted_fall이 없는 행을 넣을 수 있고, 사유 일곱 가지가 모두 들어간다", async () => {
      const r = await newRecipient();
      const i = await incident(r);
      await db.insert(schema.shadowPredictions).values(prediction(i.id, { fallProb: null, predictedFall: null, skipReason: "NO_Z" }));
      const [row] = await db.select().from(schema.shadowPredictions).where(eq(schema.shadowPredictions.incidentId, i.id));
      expect(row).toMatchObject({ skipReason: "NO_Z", fallProb: null, predictedFall: null });
      for (const reason of ["NO_CLIP", "LOW_FPS", "NO_FRAMES", "BAD_SHAPE", "TOO_SHORT", "NO_PERSON"]) {
        await db.insert(schema.shadowPredictions).values(prediction(i.id, { modelVersion: reason, fallProb: null, predictedFall: null, skipReason: reason }));
      }
    });

    it("skip_reason과 fall_prob가 둘 다 있거나 둘 다 없는 행, 한쪽 칸만 빈 행은 CHECK로 거부된다", async () => {
      const r = await newRecipient();
      const i = await incident(r);
      const check = "23514";
      expect(await pgErrorCode(tmp.pool.query(insertSql("skip_reason, fall_prob, predicted_fall", "'NO_Z', 0.5, true"), [i.id]))).toBe(check);
      expect(await pgErrorCode(tmp.pool.query(insertSql("skip_reason, fall_prob, predicted_fall", "'NO_Z', 0.5, NULL"), [i.id]))).toBe(check);
      expect(await pgErrorCode(tmp.pool.query(insertSql("skip_reason, fall_prob, predicted_fall", "'NO_Z', NULL, true"), [i.id]))).toBe(check);
      expect(await pgErrorCode(tmp.pool.query(insertSql("skip_reason, fall_prob, predicted_fall", "NULL, NULL, NULL"), [i.id]))).toBe(check);
      expect(await pgErrorCode(tmp.pool.query(insertSql("skip_reason, fall_prob, predicted_fall", "NULL, 0.5, NULL"), [i.id]))).toBe(check);
      expect(await pgErrorCode(tmp.pool.query(insertSql("skip_reason, fall_prob, predicted_fall", "NULL, NULL, true"), [i.id]))).toBe(check);
      expect(await pgErrorCode(tmp.pool.query(insertSql("skip_reason, fall_prob, predicted_fall", "'UNKNOWN', NULL, NULL"), [i.id]))).toBe(check);
      expect((await tmp.pool.query("SELECT 1 FROM shadow_predictions WHERE incident_id = $1", [i.id])).rowCount).toBe(0);
    });

    it("건너뛴 행도 (incident_id, model_name, model_version)이 같으면 두 번째는 거부되고, 판정한 행과도 겹치지 않는다", async () => {
      const r = await newRecipient();
      const i = await incident(r);
      await db.insert(schema.shadowPredictions).values(prediction(i.id, { fallProb: null, predictedFall: null, skipReason: "LOW_FPS" }));
      expect(await pgErrorCode(tmp.pool.query(insertSql("skip_reason, fall_prob, predicted_fall", "'LOW_FPS', NULL, NULL"), [i.id]))).toBe("23505");
      expect(await pgErrorCode(tmp.pool.query(insertSql("skip_reason, fall_prob, predicted_fall", "NULL, 0.3, false"), [i.id]))).toBe("23505");
    });

    it("마이그레이션 전부터 있던 판정 행은 그대로 유효하고, 되돌리면 건너뛴 행만 지워진다", async () => {
      const other = await createTempDatabase(TEST_DB_URL as string);
      try {
        const all = (await loadMigrations()).filter((m) => m.name <= SKIP);
        await migrateUp(other.pool, all.filter((m) => m.name < SKIP));
        const odb = testDb(other.pool);
        const { agency } = await createUser(odb);
        const recipient = await createRecipient(odb, agency.id);
        const [inc] = await odb
          .insert(schema.incidents)
          .values({
            displayNo: `FALL-20261217-${randomUUID().slice(0, 8)}`,
            recipientId: recipient.id,
            type: "FALL",
            status: "ESCALATED_119",
            escalationMode: "CHAIN",
            isTest: false,
            traceId: randomUUID(),
            sourceEventId: randomUUID(),
            detectedAt: minAgo(2),
            receivedAt: minAgo(2),
          })
          .returning();
        await other.pool.query("INSERT INTO shadow_predictions (incident_id, model_name, model_version, fall_prob, predicted_fall, predicted_at) VALUES ($1, 'fall-filter', '6', 0.7, true, now())", [inc!.id]);
        expect(await migrateUp(other.pool, all)).toEqual([SKIP]);
        const old = await other.pool.query("SELECT skip_reason, fall_prob, predicted_fall FROM shadow_predictions");
        expect(old.rows).toEqual([{ skip_reason: null, fall_prob: 0.7, predicted_fall: true }]);
        await other.pool.query("INSERT INTO shadow_predictions (incident_id, model_name, model_version, skip_reason, predicted_at) VALUES ($1, 'fall-filter', '7', 'NO_Z', now())", [inc!.id]);
        expect(await migrateDown(other.pool, 1, all)).toEqual([SKIP]);
        expect((await other.pool.query("SELECT model_version FROM shadow_predictions")).rows).toEqual([{ model_version: "6" }]);
        expect(await migrateUp(other.pool, all)).toEqual([SKIP]);
      } finally {
        await other.drop();
      }
    }, 60_000);
  });

  it("진행 중이거나 결과 분류가 없는 낙상 사건도 클립이 있으면 뷰에 나온다", async () => {
    const r = await newRecipient();
    const open = await incident(r, { incident: { status: "NOTIFYING_1ST" } });
    const closedNoLabel = await incident(r, { incident: { status: "DISMISSED", closedAt: minAgo(1), closedBy: userId, closeMethod: "SCREEN_ONLY" } });
    const labeled = await incident(r, { incident: { status: "RESOLVED", closedAt: minAgo(30), closedBy: userId, closeMethod: "VISIT", outcome: "REAL_FALL", outcomeBy: userId, outcomeAt: minAgo(30) } });
    for (const i of [open, closedNoLabel, labeled]) expect(await viewRow(i.id), i.status).toMatchObject({ start_type: "FALL", is_test: false });
  });

  it("클립이 없는 사건, 낙상이 아닌 사건, 모의 낙상은 나오지 않고, 누움 확인에서 낙상 절차로 넘어간 사건은 LYING_TO_FALL이다", async () => {
    const r = await newRecipient();
    const noClip = await incident(r, { clips: false });
    const help = await incident(r, { incident: { type: "HELP_REQUEST", sourceDeviceId: null } });
    const lyingConfirm = await incident(r, { incident: { type: "LYING_LONG", escalationMode: "CONFIRM_ONLY" } });
    const mock = await incident(r, { incident: { mockFallScenario: "LYING", mockFallRequestedBy: userId } });
    const lyingChain = await incident(r, { incident: { type: "LYING_LONG", escalationMode: "CHAIN" } });
    for (const i of [noClip, help, lyingConfirm, mock]) expect(await viewRow(i.id)).toBeUndefined();
    expect(await viewRow(lyingChain.id)).toMatchObject({ start_type: "LYING_TO_FALL" });
  });

  it("연출 사건도 나오고 is_test로 구분된다. 클립은 학습용 뷰와 같은 형식이고 감지한 카메라가 앞이다", async () => {
    const r = await newRecipient();
    const i = await incident(r, { incident: { isTest: true } });
    const row = await viewRow(i.id);
    expect(row).toMatchObject({ is_test: true });
    expect(row?.clips).toEqual([{ device_id: r.cam.id, detected: true, fps: 30, frames: [{ t: 0, posture: "STANDING", lm: [[0.1, 0.2, 0, 0.9]] }], schema_version: 2, landmark_model: "mediapipe-pose-33" }]);
  });

  it("칸은 명세 표와 같고 라벨·대상자 ID·outcome_by·이름·주소·전화번호·메모 칸이 없다", async () => {
    const { rows } = await tmp.pool.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ml_shadow_incidents' ORDER BY ordinal_position",
    );
    expect(rows.map((c) => c.column_name)).toEqual(["incident_id", "start_type", "is_test", "detected_at", "clips"]);
  });

  it("ml_job은 뷰와 shadow_predictions를 읽고 쓰며, incidents를 직접 읽으면 권한 오류가 난다", async () => {
    const r = await newRecipient();
    const i = await incident(r);
    const rows = await asRole("ml_job", async (q) => ((await q(`SELECT incident_id FROM ml_shadow_incidents WHERE incident_id = '${i.id}'`)) as { rows: unknown[] }).rows);
    expect(rows).toHaveLength(1);
    expect(await asRoleError("ml_job", "SELECT 1 FROM incidents LIMIT 1")).toBe("42501");
    expect(await asRoleError("ml_job", "SELECT 1 FROM incident_clips LIMIT 1")).toBe("42501");
    expect(await asRoleError("ml_job", "SELECT 1 FROM shadow_predictions")).toBeUndefined();
    expect(await asRoleError("ml_job", `INSERT INTO shadow_predictions (incident_id, model_name, model_version, fall_prob, predicted_fall, predicted_at) VALUES ('${i.id}', 'm', '1', 0.5, true, now())`)).toBeUndefined();
    expect(await asRoleError("ml_job", "UPDATE shadow_predictions SET fall_prob = 0.1 WHERE skip_reason IS NULL")).toBeUndefined();
    expect(await asRoleError("ml_job", "DELETE FROM shadow_predictions")).toBe("42501");
  });

  it("grafana_ro는 shadow_predictions만 읽고, 뷰와 incidents는 읽지 못하며 쓰지 못한다", async () => {
    expect(await asRoleError("grafana_ro", "SELECT 1 FROM shadow_predictions")).toBeUndefined();
    expect(await asRoleError("grafana_ro", "SELECT 1 FROM ml_shadow_incidents")).toBe("42501");
    expect(await asRoleError("grafana_ro", "SELECT 1 FROM incidents LIMIT 1")).toBe("42501");
    expect(await asRoleError("grafana_ro", "UPDATE shadow_predictions SET fall_prob = 0.1")).toBe("42501");
  });

  it("뷰는 만든 계정의 권한으로 읽히고(security_invoker 끔), 되돌리면 뷰와 표만 지우며 다시 올려도 된다", async () => {
    const opts = await tmp.pool.query("SELECT reloptions FROM pg_class WHERE relname = 'ml_shadow_incidents'");
    expect(opts.rows[0].reloptions).toBeNull();
    const other = await createTempDatabase(TEST_DB_URL as string);
    try {
      const all = (await loadMigrations()).filter((m) => m.name <= MIGRATION);
      expect(await migrateUp(other.pool, all)).toContain(MIGRATION);
      expect(await migrateDown(other.pool, 1, all)).toEqual([MIGRATION]);
      const left = await other.pool.query("SELECT to_regclass('public.ml_shadow_incidents') AS v, to_regclass('public.shadow_predictions') AS t, to_regclass('public.ml_training_incidents') AS tv");
      expect(left.rows[0]).toEqual({ v: null, t: null, tv: "ml_training_incidents" });
      expect(await migrateUp(other.pool, all)).toEqual([MIGRATION]);
    } finally {
      await other.drop();
    }
  }, 60_000);
});
