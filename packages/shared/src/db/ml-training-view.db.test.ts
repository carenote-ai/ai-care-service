// 학습용 뷰 `ml_training_incidents` (명세 08 F-AI-01, 07장 4-9, 이슈 #201 완료 조건).
// 다른 이슈의 API(조치·다시 열기·보고서 승인)는 부르지 않고, 그 결과로 남는 DB 행을 직접 넣어 뷰만 확인합니다.
// `TEST_DB_URL`이 없으면 건너뜁니다. 로컬 실행 방법은 packages/shared/db/README.md.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createRecipient, createUser, testDb, type TestDb } from "../queue/test-fixtures.js";
import { loadMigrations, migrateDown, migrateUp } from "./migrate.js";
import { syncMlViewSettings } from "./ml-view-settings.js";
import * as schema from "./schema/index.js";
import { createTempDatabase, pgErrorCode, TEST_DB_URL, type TempDatabase } from "./test-db.js";

const MIGRATION = "202612171500_ml_training_incidents";
/** 시험 전용 고정 키(운영 키 아님). 운영은 인프라 db-init이 Secrets Manager 값을 넣습니다(#642). */
const DEV_KEY = Buffer.alloc(32, 7);
const WINDOW_MIN = 10;
const minAgo = (n: number) => new Date(Date.now() - n * 60_000);
const pseudonymOf = (recipientId: string, key: Buffer = DEV_KEY) => createHmac("sha256", key).update(recipientId, "utf8").digest("hex");

type IncidentInsert = typeof schema.incidents.$inferInsert;
type ActionType = (typeof schema.incidentActions.$inferInsert)["actionType"];

describe.skipIf(!TEST_DB_URL)("학습용 뷰 ml_training_incidents (#201)", () => {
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
  beforeEach(async () => {
    await tmp.pool.query("DELETE FROM ml_private.pseudonym_key");
    await tmp.pool.query("INSERT INTO ml_private.pseudonym_key (id, key) VALUES (1, $1)", [DEV_KEY]);
    await syncMlViewSettings(db, { reopenWindowMin: WINDOW_MIN });
  });

  async function newRecipient() {
    const recipient = await createRecipient(db, agencyId);
    const device = async (label: string) =>
      (
        await db
          .insert(schema.devices)
          .values({ recipientId: recipient.id, location: "BEDROOM", label, status: "ACTIVE", tokenId: randomUUID(), appVersion: "0.1.0" })
          .returning()
      )[0]!;
    return { recipientId: recipient.id, camA: await device("안방"), camB: await device("거실") };
  }

  /** 끝난 낙상 사건 하나. 기본은 담당자가 오탐으로 끝내고 결과 분류 FALSE_ALARM을 넣은 지 11분 지난 사건입니다. */
  async function closedIncident(
    r: Awaited<ReturnType<typeof newRecipient>>,
    options: { incident?: Partial<IncidentInsert>; actions?: ActionType[]; clips?: "none" | "one" | "two" } = {},
  ) {
    const [row] = await db
      .insert(schema.incidents)
      .values({
        displayNo: `FALL-20261217-${randomUUID().slice(0, 8)}`,
        recipientId: r.recipientId,
        type: "FALL",
        status: "DISMISSED",
        escalationMode: "CHAIN",
        isTest: false,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        sourceDeviceId: r.camA.id,
        detectedAt: minAgo(20),
        receivedAt: minAgo(20),
        score: 72,
        features: { dropSpeed: 1.2 },
        configVersion: "cfg-test",
        closedAt: minAgo(11),
        closedBy: userId,
        closeMethod: "SCREEN_ONLY",
        outcome: "FALSE_ALARM",
        falseAlarmReason: "SIT_OR_LIE",
        outcomeBy: userId,
        outcomeAt: minAgo(11),
        ...options.incident,
      })
      .returning();
    const incident = row!;
    const clips = options.clips ?? "one";
    const frames = [{ t: 0, posture: "STANDING", lm: [[0.1, 0.2, 0, 0.9]] }];
    if (clips !== "none") {
      // 감지하지 않은 카메라를 먼저 넣어도 뷰에서는 감지한 카메라가 앞에 옵니다.
      if (clips === "two") {
        await db.insert(schema.incidentClips).values({ incidentId: incident.id, deviceId: r.camB.id, fps: 15, startAt: minAgo(20), frames, schemaVersion: 2 });
      }
      await db.insert(schema.incidentClips).values({ incidentId: incident.id, deviceId: r.camA.id, fps: 30, startAt: minAgo(20), frames, schemaVersion: 2 });
    }
    for (const actionType of options.actions ?? ["FALSE_ALARM"]) {
      await db.insert(schema.incidentActions).values({ incidentId: incident.id, userId, actionType, memo: "메모", clientRequestId: randomUUID(), actedAt: minAgo(12) });
    }
    return incident;
  }

  async function viewRow(incidentId: string) {
    const { rows } = await tmp.pool.query("SELECT * FROM ml_training_incidents WHERE incident_id = $1", [incidentId]);
    return rows[0] as Record<string, unknown> | undefined;
  }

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

  async function asRoleError(role: "ml_job" | "grafana_ro", sql: string): Promise<string | undefined> {
    return asRole(role, (q) => pgErrorCode(q(sql)));
  }

  it("오탐·현장 대응·119 신고로 끝내고 결과 분류를 넣은 낙상 사건이 종료 10분 뒤 라벨과 함께 나온다", async () => {
    const r = await newRecipient();
    const falseAlarm = await closedIncident(r);
    const onSite = await closedIncident(r, { incident: { status: "RESOLVED", closeMethod: "VISIT", outcome: "REAL_FALL", falseAlarmReason: null }, actions: ["ON_SITE"] });
    const call = await closedIncident(r, { incident: { status: "RESOLVED", closeMethod: "CALL_119", outcome: "REAL_FALL", falseAlarmReason: null }, actions: ["ON_SITE", "CALL_119"] });

    expect(await viewRow(falseAlarm.id)).toMatchObject({ label: "FALSE_ALARM", false_alarm_reason: "SIT_OR_LIE", action_label: "FALSE_ALARM", close_method: "SCREEN_ONLY", start_type: "FALL" });
    expect(await viewRow(onSite.id)).toMatchObject({ label: "REAL_FALL", false_alarm_reason: null, action_label: "ON_SITE", close_method: "VISIT" });
    expect(await viewRow(call.id)).toMatchObject({ label: "REAL_FALL", action_label: "CALL_119", close_method: "CALL_119" });
    expect(await viewRow(call.id)).toMatchObject({ is_test: false, score: 72, features: { dropSpeed: 1.2 }, config_version: "cfg-test" });
  });

  it("끝나지 않았거나 끝난 지 10분이 안 된 사건은 없고, 설정 값이 바뀌면 API가 맞춘 값으로 거른다", async () => {
    const r = await newRecipient();
    const open = await closedIncident(r, { incident: { status: "RECOVERY_PENDING", closedAt: null, closeMethod: null } });
    const recent = await closedIncident(r, { incident: { closedAt: minAgo(5) } });
    const old = await closedIncident(r, { incident: { closedAt: minAgo(11) } });
    expect(await viewRow(open.id)).toBeUndefined();
    expect(await viewRow(recent.id)).toBeUndefined();
    expect(await viewRow(old.id)).toBeDefined();

    await syncMlViewSettings(db, { reopenWindowMin: 30 });
    expect(await viewRow(old.id)).toBeUndefined();
    expect((await tmp.pool.query("SELECT 1 FROM ml_view_settings")).rowCount).toBe(1);
  });

  it("오탐으로 끝낸 뒤 10분 안에 다시 열어 119로 바뀐 사건은 action_label이 CALL_119이고, 원래 사건은 없다", async () => {
    const r = await newRecipient();
    // 다시 열기(#179)는 원래 사건의 결과 분류를 OTHER로 바꾸고, 같은 감지 정보로 새 사건을 만들어 좌표를 복사합니다.
    const original = await closedIncident(r, { incident: { closedAt: minAgo(14), outcome: "OTHER", falseAlarmReason: null } });
    const reopened = await closedIncident(r, {
      incident: { reopenedFromId: original.id, status: "RESOLVED", closeMethod: "CALL_119", outcome: "REAL_FALL", falseAlarmReason: null, closedAt: minAgo(11) },
      actions: ["CALL_119"],
    });
    expect(await viewRow(original.id)).toBeUndefined();
    expect(await viewRow(reopened.id)).toMatchObject({ action_label: "CALL_119", label: "REAL_FALL" });
  });

  it("본인이 닫은 사건, 새 사건으로 이어진 사건, 결과 분류가 OTHER이거나 없는 사건, 클립이 없는 사건, 모의 낙상은 없다", async () => {
    const r = await newRecipient();
    const self = await closedIncident(r, { incident: { closeMethod: "SELF_CONFIRM", closedBy: null }, actions: [] });
    const next = await closedIncident(r, { incident: { closeMethod: "NEW_INCIDENT" } });
    const other = await closedIncident(r, { incident: { outcome: "OTHER", falseAlarmReason: null } });
    const empty = await closedIncident(r, { incident: { outcome: null, falseAlarmReason: null, outcomeBy: null, outcomeAt: null } });
    const noClip = await closedIncident(r, { clips: "none" });
    const mock = await closedIncident(r, { incident: { mockFallScenario: "LYING", mockFallRequestedBy: userId } });
    for (const incident of [self, next, other, empty, noClip, mock]) {
      expect(await viewRow(incident.id)).toBeUndefined();
    }
  });

  it("낙상이 아닌 사건은 없고, 누움 확인에서 낙상 절차로 넘어간 사건은 LYING_TO_FALL로 나온다", async () => {
    const r = await newRecipient();
    const help = await closedIncident(r, { incident: { type: "HELP_REQUEST", sourceDeviceId: null } });
    const lyingConfirm = await closedIncident(r, { incident: { type: "LYING_LONG", escalationMode: "CONFIRM_ONLY" } });
    const lyingChain = await closedIncident(r, { incident: { type: "LYING_LONG", escalationMode: "CHAIN" } });
    expect(await viewRow(help.id)).toBeUndefined();
    expect(await viewRow(lyingConfirm.id)).toBeUndefined();
    expect(await viewRow(lyingChain.id)).toMatchObject({ start_type: "LYING_TO_FALL" });
  });

  it("자동 신고 사건은 사건 보고서 승인(결과 분류 입력) 뒤 CALL_119로 나온다", async () => {
    const r = await newRecipient();
    const auto = await closedIncident(r, {
      incident: { status: "ESCALATED_119", escalatedAt: minAgo(15), closeMethod: null, closedBy: null, outcome: null, falseAlarmReason: null, outcomeBy: null, outcomeAt: null },
      actions: [],
    });
    expect(await viewRow(auto.id)).toBeUndefined();
    // 보고서 승인(F-INC-04 3번)이 결과 분류를 넣은 뒤의 행.
    await tmp.pool.query("UPDATE incidents SET outcome = 'REAL_FALL', outcome_by = $2, outcome_at = now() WHERE id = $1", [auto.id, userId]);
    expect(await viewRow(auto.id)).toMatchObject({ label: "REAL_FALL", action_label: "CALL_119" });
  });

  it("연출 사건도 나오고 is_test로 구분된다", async () => {
    const r = await newRecipient();
    const demo = await closedIncident(r, { incident: { isTest: true } });
    expect(await viewRow(demo.id)).toMatchObject({ is_test: true });
  });

  it("칸은 명세 표와 같고 outcome_by·이름·주소·전화번호·메모·원래 recipient_id가 없다", async () => {
    const { rows } = await tmp.pool.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ml_training_incidents' ORDER BY ordinal_position",
    );
    expect(rows.map((c) => c.column_name)).toEqual([
      "incident_id",
      "recipient_key",
      "start_type",
      "is_test",
      "detected_at",
      "config_version",
      "score",
      "features",
      "clips",
      "label",
      "false_alarm_reason",
      "action_label",
      "close_method",
      "closed_at",
    ]);
  });

  it("clips는 카메라별 device_id·감지 여부·fps·frames·schema_version·landmark_model이고 감지한 카메라가 앞이다", async () => {
    const r = await newRecipient();
    const incident = await closedIncident(r, { clips: "two" });
    const row = await viewRow(incident.id);
    expect(row?.clips).toEqual([
      { device_id: r.camA.id, detected: true, fps: 30, frames: [{ t: 0, posture: "STANDING", lm: [[0.1, 0.2, 0, 0.9]] }], schema_version: 2, landmark_model: "mediapipe-pose-33" },
      { device_id: r.camB.id, detected: false, fps: 15, frames: [{ t: 0, posture: "STANDING", lm: [[0.1, 0.2, 0, 0.9]] }], schema_version: 2, landmark_model: "mediapipe-pose-33" },
    ]);
  });

  it("대상자 ID는 원래 값이 아닌 HMAC 가명 ID이고 같은 대상자는 같은 값이다", async () => {
    const r1 = await newRecipient();
    const r2 = await newRecipient();
    const a = await viewRow((await closedIncident(r1)).id);
    const b = await viewRow((await closedIncident(r1)).id);
    const c = await viewRow((await closedIncident(r2)).id);
    expect(a?.recipient_key).toBe(pseudonymOf(r1.recipientId));
    expect(a?.recipient_key).toMatch(/^[0-9a-f]{64}$/);
    expect(a?.recipient_key).not.toContain(r1.recipientId.replace(/-/g, ""));
    expect(b?.recipient_key).toBe(a?.recipient_key);
    expect(c?.recipient_key).toBe(pseudonymOf(r2.recipientId));
    expect(c?.recipient_key).not.toBe(a?.recipient_key);

    // 키를 바꾸면 가명 ID가 모두 바뀝니다(#642 3: 키가 샜거나 학습 자료를 새로 쌓을 때만 바꿈).
    const otherKey = randomBytes(32);
    await tmp.pool.query("UPDATE ml_private.pseudonym_key SET key = $1 WHERE id = 1", [otherKey]);
    expect((await viewRow(a!.incident_id as string))?.recipient_key).toBe(pseudonymOf(r1.recipientId, otherKey));
  });

  it("키 줄이나 설정 줄이 없으면 뷰는 빈 결과다", async () => {
    const r = await newRecipient();
    const incident = await closedIncident(r);
    expect(await viewRow(incident.id)).toBeDefined();
    await tmp.pool.query("DELETE FROM ml_private.pseudonym_key");
    expect(await viewRow(incident.id)).toBeUndefined();
    await tmp.pool.query("INSERT INTO ml_private.pseudonym_key (id, key) VALUES (1, $1)", [DEV_KEY]);
    await tmp.pool.query("DELETE FROM ml_view_settings");
    expect(await viewRow(incident.id)).toBeUndefined();
  });

  it("ml_job은 뷰를 읽고, incidents·incident_clips·키 표·설정 표를 직접 읽으면 권한 오류가 난다", async () => {
    const r = await newRecipient();
    const incident = await closedIncident(r);
    const rows = await asRole("ml_job", async (q) => ((await q(`SELECT recipient_key FROM ml_training_incidents WHERE incident_id = '${incident.id}'`)) as { rows: { recipient_key: string }[] }).rows);
    expect(rows).toEqual([{ recipient_key: pseudonymOf(r.recipientId) }]);
    expect(await asRoleError("ml_job", "SELECT 1 FROM incidents LIMIT 1")).toBe("42501");
    expect(await asRoleError("ml_job", "SELECT 1 FROM incident_clips LIMIT 1")).toBe("42501");
    expect(await asRoleError("ml_job", "SELECT key FROM ml_private.pseudonym_key")).toBe("42501");
    expect(await asRoleError("ml_job", "SELECT 1 FROM ml_view_settings")).toBe("42501");
  });

  it("grafana_ro는 대상자 ID 칸과 키 표를 읽을 수 없고 나머지 칸은 읽는다", async () => {
    const r = await newRecipient();
    const incident = await closedIncident(r);
    const rows = await asRole("grafana_ro", async (q) => ((await q(`SELECT label, action_label FROM ml_training_incidents WHERE incident_id = '${incident.id}'`)) as { rows: unknown[] }).rows);
    expect(rows).toEqual([{ label: "FALSE_ALARM", action_label: "FALSE_ALARM" }]);
    expect(await asRoleError("grafana_ro", "SELECT recipient_key FROM ml_training_incidents")).toBe("42501");
    expect(await asRoleError("grafana_ro", "SELECT * FROM ml_training_incidents")).toBe("42501");
    expect(await asRoleError("grafana_ro", "SELECT key FROM ml_private.pseudonym_key")).toBe("42501");
    expect(await asRoleError("grafana_ro", "SELECT 1 FROM incidents LIMIT 1")).toBe("42501");
  });

  it("마이그레이션은 키 표가 없는 로컬 DB에 대역을 만들고, 되돌리면 뷰와 설정 표만 지우며 다시 올려도 된다", async () => {
    const other = await createTempDatabase(TEST_DB_URL as string);
    try {
      const all = (await loadMigrations()).filter((m) => m.name <= MIGRATION);
      await migrateUp(other.pool, all.filter((m) => m.name !== MIGRATION));
      expect((await other.pool.query("SELECT to_regclass('ml_private.pseudonym_key') AS t")).rows[0].t).toBeNull();
      expect(await migrateUp(other.pool, all)).toEqual([MIGRATION]);
      // 대역 키 표: 줄 없음, PUBLIC 권한 없음.
      expect((await other.pool.query("SELECT 1 FROM ml_private.pseudonym_key")).rowCount).toBe(0);
      const keyAcl = await other.pool.query("SELECT has_schema_privilege('ml_job', 'ml_private', 'USAGE') AS u, has_schema_privilege('grafana_ro', 'ml_private', 'USAGE') AS g");
      expect(keyAcl.rows[0]).toEqual({ u: false, g: false });
      expect(await pgErrorCode(other.pool.query("INSERT INTO ml_private.pseudonym_key (id, key) VALUES (1, '\\x00'::bytea)"))).toBe("23514");
      expect(await pgErrorCode(other.pool.query("INSERT INTO ml_view_settings (reopen_window_min) VALUES (0)"))).toBe("23514");
      await other.pool.query("INSERT INTO ml_view_settings (reopen_window_min) VALUES (10)");
      expect(await pgErrorCode(other.pool.query("INSERT INTO ml_view_settings (reopen_window_min) VALUES (10)"))).toBe("23505");
      // 뷰는 만든 계정의 권한으로 읽힘(security_invoker 끔).
      const opts = await other.pool.query("SELECT reloptions FROM pg_class WHERE relname = 'ml_training_incidents'");
      expect(opts.rows[0].reloptions).toBeNull();

      expect(await migrateDown(other.pool, 1, all)).toEqual([MIGRATION]);
      const left = await other.pool.query("SELECT to_regclass('public.ml_training_incidents') AS v, to_regclass('public.ml_view_settings') AS s, to_regclass('ml_private.pseudonym_key') AS k");
      expect(left.rows[0]).toEqual({ v: null, s: null, k: "ml_private.pseudonym_key" });
      expect(await migrateUp(other.pool, all)).toEqual([MIGRATION]);
    } finally {
      await other.drop();
    }
  }, 60_000);
});
