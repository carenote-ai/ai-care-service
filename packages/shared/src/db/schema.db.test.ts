// 마이그레이션과 제약을 실제 PostgreSQL로 확인합니다 (#79 완료 조건).
// `TEST_DB_URL`이 없으면 건너뜁니다. 로컬 실행 방법은 packages/shared/db/README.md.
import { randomBytes, randomUUID } from "node:crypto";
import { eq, getTableName, is } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCipher } from "../crypto/field-cipher.js";
import { loadMigrations, migrateDown, migrateUp } from "./migrate.js";
import * as schema from "./schema/index.js";
import { createTempDatabase, pgErrorCode, TEST_DB_URL, type TempDatabase } from "./test-db.js";

const tables = (Object.values(schema) as unknown[]).filter((v) => is(v, PgTable)) as PgTable[];

/** Drizzle 타입 이름을 PostgreSQL `format_type` 이름으로 맞춥니다. */
const pgTypeName = (type: string) => (type === "time" ? "time without time zone" : type.replace(/, /g, ","));

describe.skipIf(!TEST_DB_URL)("DB 스키마 (명세 7장)", () => {
  let tmp: TempDatabase;
  let db: NodePgDatabase<typeof schema>;

  beforeAll(async () => {
    tmp = await createTempDatabase(TEST_DB_URL as string);
    db = drizzle(tmp.pool, { schema });
  });
  afterAll(async () => {
    await tmp?.drop();
  });

  const publicTables = async () =>
    (
      await tmp.pool.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name",
      )
    ).rows.map((r) => r.table_name);

  describe("마이그레이션", () => {
    const ALL = ["202612071208_initial_schema", "202612092330_mock_fall", "202612101500_default_agency", "202612101700_documents_original_deleted", "202612131900_incident_devices_shadow_model", "202612141200_incidents_source_device_id", "202612141500_shadow_fall_records", "202612141610_detection_config_versions", "202612141800_notification_type_help_request_limited", "202612151600_fall_sensitivity_settings", "202612151700_refresh_token_rotation", "202612161500_report_delivery_resend", "202612161800_report_chunks", "202612171500_ml_training_incidents", "202612171600_shadow_predictions", "202612171800_shadow_predictions_skip_reason", "202612171810_recipient_devices", "202612181200_server_alive_marks", "202612181300_reports_supplement", "202612181400_report_agency_recipient_snapshot", "202612181500_notification_type_recipient_activated", "202612181700_llm_model_settings", "202612181730_user_absences", "202612190900_emergency_call_payload_missing", "202612201200_admin_backup_codes", "202612211200_ml_shadow_eval"];

    it("빈 DB에 올리고, 내리고, 다시 올려도 오류가 없다", async () => {
      const migrations = await loadMigrations();
      expect(migrations.map((m) => m.name)).toEqual(ALL);

      expect(await migrateUp(tmp.pool)).toEqual(ALL);
      expect(await publicTables()).toHaveLength(44);
      expect(await migrateUp(tmp.pool)).toEqual([]); // 이미 적용한 것은 건너뜀

      expect(await migrateDown(tmp.pool, ALL.length)).toEqual([...ALL].reverse());
      expect(await publicTables()).toEqual([]);
      const fns = await tmp.pool.query("SELECT 1 FROM pg_proc WHERE proname IN ('set_updated_at', 'reject_row_change')");
      expect(fns.rowCount).toBe(0);

      expect(await migrateUp(tmp.pool)).toEqual(ALL);
      expect(await publicTables()).toHaveLength(44);
    });

    it("모의 낙상 마이그레이션(#415)은 이미 있는 시드 시뮬레이터 기기 행만 is_simulator를 켜고, 되돌리면 칸만 지운다", async () => {
      const other = await createTempDatabase(TEST_DB_URL as string);
      try {
        const all = await loadMigrations();
        await migrateUp(other.pool, all.slice(0, 1));
        // 운영처럼 첫 마이그레이션과 시드(PR #411)가 들어간 DB: 시드 고정 ID 시뮬레이터 기기와 다른 기기 하나.
        const SEED_SIMULATOR = "50000000-0000-4000-8000-000000000003";
        const otherDb = drizzle(other.pool, { schema });
        const [ag] = await otherDb.insert(schema.agencies).values({ sido: "서울특별시", sigungu: "종로구", name: "기관", reportEmail: "a@example.test", phone: "02-000-0000" }).returning();
        const [rc] = await otherDb
          .insert(schema.recipients)
          .values({
            recipientCode: "TEST-S01",
            name: "가명",
            birthDate: "1940-01-01",
            gender: "F",
            addressRegion: "테스트동",
            addressDetailEnc: "x",
            agencyId: ag!.id,
            careGroup: "GENERAL",
            benefitType: "BASIC",
            isSpecializedSupport: false,
            serviceStartDate: "2026-12-01",
            emergencyContactsEnc: "x",
            sleepStart: "22:00",
            sleepEnd: "06:00",
            isGuardianAlertEnabled: false,
            status: "ACTIVE",
          })
          .returning();
        // 첫 마이그레이션에는 is_simulator 칸이 없으므로 SQL로 넣습니다.
        for (const id of [SEED_SIMULATOR, randomUUID()]) {
          await other.pool.query(
            "INSERT INTO devices (id, recipient_id, location, label, status, token_id, app_version, is_demo_mode_allowed) VALUES ($1, $2, 'OTHER', '기기', 'ACTIVE', $3, '0.1.0', true)",
            [id, rc!.id, `t-${id}`],
          );
        }
        // 이 시험은 모의 낙상 마이그레이션까지만 봅니다. 뒤의 마이그레이션은 각자의 시험에서 봅니다.
        const upToMockFall = all.slice(0, 2);
        expect(await migrateUp(other.pool, upToMockFall)).toEqual(["202612092330_mock_fall"]);
        const flags = await other.pool.query<{ id: string; is_simulator: boolean }>("SELECT id, is_simulator FROM devices ORDER BY is_simulator DESC");
        expect(flags.rows.map((r) => [r.id === SEED_SIMULATOR, r.is_simulator])).toEqual([
          [true, true],
          [false, false],
        ]);

        expect(await migrateDown(other.pool, 1, upToMockFall)).toEqual(["202612092330_mock_fall"]);
        const cols = await other.pool.query(
          "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name IN ('is_simulator', 'mock_fall_scenario', 'mock_fall_requested_by')",
        );
        expect(cols.rowCount).toBe(0);
        expect((await other.pool.query("SELECT 1 FROM devices")).rowCount).toBe(2);
      } finally {
        await other.drop();
      }
      // 임시 DB를 하나 더 만들고 마이그레이션을 올리므로 기본 5초보다 오래 걸릴 수 있습니다.
    }, 30_000);

    it("기본 기관 마이그레이션(#173)은 기관 1건을 한 번만 넣고, 이미 있는 같은 ID·다른 기관은 그대로 두고, 되돌리면 아무도 가리키지 않을 때만 지운다", async () => {
      const DEFAULT_AGENCY = "20000000-0000-4000-8000-000000000001";
      const name = "202612101500_default_agency";
      const all = await loadMigrations();
      const migration = all.find((m) => m.name === name)!;
      // 뒤에 붙는 마이그레이션은 이 시험에서 보지 않습니다.
      const upToDefault = all.slice(0, all.indexOf(migration) + 1);
      const agencyRows = async (pool: TempDatabase["pool"]) =>
        (await pool.query("SELECT id, sido, sigungu, name, report_email, phone FROM agencies ORDER BY id")).rows;
      const expected = {
        id: DEFAULT_AGENCY,
        sido: "서울특별시",
        sigungu: "○○구",
        name: "시범 기관",
        report_email: "agency@example.test",
        phone: "02-000-0000",
      };

      // 1) 빈 DB: 1건. 같은 SQL을 다시 돌려도 1건.
      const empty = await createTempDatabase(TEST_DB_URL as string);
      try {
        await migrateUp(empty.pool, upToDefault);
        expect(await agencyRows(empty.pool)).toEqual([expected]);
        await empty.pool.query(migration.up);
        expect(await agencyRows(empty.pool)).toEqual([expected]);

        // 되돌리기: 이 기관을 가리키는 사용자가 있으면 남기고, 없으면 지운다.
        const userId = randomUUID();
        await empty.pool.query(
          "INSERT INTO users (id, login_id, password_hash, name, phone_enc, role, status, agency_id, terms_version, terms_agreed_at) VALUES ($1, $2, 'x', '가명', 'x', 'CARE_WORKER', 'PENDING', $3, 'v1', now())",
          [userId, `u-${userId}`, DEFAULT_AGENCY],
        );
        expect(await migrateDown(empty.pool, 1, upToDefault)).toEqual([name]);
        expect(await agencyRows(empty.pool)).toEqual([expected]);
        await empty.pool.query("DELETE FROM users WHERE id = $1", [userId]);
        await empty.pool.query(migration.down);
        expect(await agencyRows(empty.pool)).toEqual([]);
      } finally {
        await empty.drop();
      }

      // 2) 시드가 이미 들어간 DB: 같은 ID의 기관(값을 고쳐 둔 행)과 다른 기관이 있으면 둘 다 그대로 둔다.
      const seeded = await createTempDatabase(TEST_DB_URL as string);
      try {
        await migrateUp(seeded.pool, upToDefault.filter((m) => m.name !== name));
        const otherId = randomUUID();
        await seeded.pool.query(
          "INSERT INTO agencies (id, sido, sigungu, name, report_email, phone) VALUES ($1, '서울특별시', '강남구', '고친 기관', 'changed@example.test', '02-000-0009'), ($2, '서울특별시', '종로구', '다른 기관', 'b@example.test', '02-000-0001')",
          [DEFAULT_AGENCY, otherId],
        );
        const before = await agencyRows(seeded.pool);
        expect(await migrateUp(seeded.pool, upToDefault)).toEqual([name]);
        expect(await agencyRows(seeded.pool)).toEqual(before);
      } finally {
        await seeded.drop();
      }
    }, 30_000);

    it("PDF 원본 삭제 표시 마이그레이션(#153)은 documents에 null 허용 칸 하나만 더하고, 되돌리면 칸만 지운다", async () => {
      const other = await createTempDatabase(TEST_DB_URL as string);
      try {
        const name = "202612101700_documents_original_deleted";
        // 이 시험은 이 마이그레이션까지만 봅니다. 뒤의 마이그레이션은 각자의 시험에서 봅니다.
        const all = (await loadMigrations()).filter((m) => m.name <= name);
        await migrateUp(other.pool, all.filter((m) => m.name !== name));
        expect(await migrateUp(other.pool, all)).toEqual([name]);
        const col = await other.pool.query<{ is_nullable: string; data_type: string }>(
          "SELECT is_nullable, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'documents' AND column_name = 'original_deleted_at'",
        );
        expect(col.rows).toEqual([{ is_nullable: "YES", data_type: "timestamp with time zone" }]);

        expect(await migrateDown(other.pool, 1, all)).toEqual([name]);
        const gone = await other.pool.query("SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'original_deleted_at'");
        expect(gone.rowCount).toBe(0);
      } finally {
        await other.drop();
      }
    }, 30_000);
    it("섀도 모델 점수 마이그레이션(#604)은 incident_devices에 null 허용 jsonb 칸 하나만 더하고, 기존 행은 null이며, 되돌리면 칸만 지운다", async () => {
      const other = await createTempDatabase(TEST_DB_URL as string);
      try {
        const name = "202612131900_incident_devices_shadow_model";
        const all = (await loadMigrations()).filter((m) => m.name <= name);
        await migrateUp(other.pool, all.filter((m) => m.name !== name));
        const cols = async () =>
          (
            await other.pool.query<{ is_nullable: string; data_type: string; column_default: string | null }>(
              "SELECT is_nullable, data_type, column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'incident_devices' AND column_name = 'shadow_model'",
            )
          ).rows;
        expect(await cols()).toEqual([]);
        expect(await migrateUp(other.pool, all)).toEqual([name]);
        expect(await cols()).toEqual([{ is_nullable: "YES", data_type: "jsonb", column_default: null }]);

        expect(await migrateDown(other.pool, 1, all)).toEqual([name]);
        expect(await cols()).toEqual([]);
        const gone = await other.pool.query("SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'shadow_model'");
        expect(gone.rowCount).toBe(0);
      } finally {
        await other.drop();
      }
    }, 30_000);

    it("사건 유일 색인 마이그레이션(#561)은 source_device_id를 사건을 만든 이벤트의 기기로 채우고 수정 시각은 그대로 두며, 색인을 기기 + 이벤트 번호로 바꾸고, 되돌리면 칸과 색인이 처음대로다", async () => {
      const other = await createTempDatabase(TEST_DB_URL as string);
      try {
        const name = "202612141200_incidents_source_device_id";
        const all = (await loadMigrations()).filter((m) => m.name <= name);
        await migrateUp(other.pool, all.filter((m) => m.name !== name));
        // 이 마이그레이션 전의 표에 SQL로 넣습니다(Drizzle 정의에는 이미 새 칸이 있음).
        const q = <T extends object = Record<string, unknown>>(text: string, params: unknown[] = []) => other.pool.query<T & pg.QueryResultRow>(text, params);
        const [ag] = (await q<{ id: string }>("INSERT INTO agencies (sido, sigungu, name, report_email, phone) VALUES ('서울특별시', '종로구', '기관', 'a@example.test', '02-000-0000') RETURNING id")).rows;
        const [rc] = (
          await q<{ id: string }>(
            `INSERT INTO recipients (recipient_code, name, birth_date, gender, address_region, address_detail_enc, agency_id, care_group, benefit_type,
               is_specialized_support, service_start_date, emergency_contacts_enc, sleep_start, sleep_end, is_guardian_alert_enabled, status)
             VALUES ('TEST-M561', '가명', '1940-01-01', 'F', '테스트동', 'x', $1, 'GENERAL', 'BASIC', false, '2026-12-01', 'x', '22:00', '06:00', false, 'ACTIVE') RETURNING id`,
            [ag!.id],
          )
        ).rows;
        const deviceA = randomUUID();
        const deviceB = randomUUID();
        for (const id of [deviceA, deviceB]) {
          await q("INSERT INTO devices (id, recipient_id, location, label, status, token_id, app_version) VALUES ($1, $2, 'OTHER', '기기', 'ACTIVE', $3, '0.1.0')", [id, rc!.id, `t-${id}`]);
        }
        const insertIncident = async (sourceEventId: string) =>
          (
            await q<{ id: string }>(
              `INSERT INTO incidents (display_no, recipient_id, type, status, escalation_mode, is_test, trace_id, source_event_id, detected_at, received_at, updated_at)
               VALUES ($1, $2, 'FALL', 'RESOLVED', 'CHAIN', true, $3, $4, now(), now(), '2026-12-01T00:00:00Z') RETURNING id`,
              [`FALL-20261201-${randomUUID().slice(0, 8)}`, rc!.id, randomUUID(), sourceEventId],
            )
          ).rows[0]!.id;
        const camera = (incidentId: string, deviceId: string, eventId: string, createdAt: string) =>
          q("INSERT INTO incident_devices (incident_id, device_id, event_id, event_type, detected_at, created_at) VALUES ($1, $2, $3, 'FALL_DETECTED', now(), $4)", [
            incidentId,
            deviceId,
            eventId,
            createdAt,
          ]);
        // 1) 기기 B가 만들고 기기 A가 병합된 사건, 2) 같은 이벤트 ID로 기기 B가 먼저·기기 A가 뒤에 붙은 사건, 3) 카메라 줄이 없는 사건
        const e1 = randomUUID();
        const i1 = await insertIncident(e1);
        await camera(i1, deviceB, e1, "2026-12-01T00:00:01Z");
        await camera(i1, deviceA, randomUUID(), "2026-12-01T00:00:02Z");
        const e2 = randomUUID();
        const i2 = await insertIncident(e2);
        await camera(i2, deviceA, e2, "2026-12-01T00:00:02Z");
        await camera(i2, deviceB, e2, "2026-12-01T00:00:01Z");
        const i3 = await insertIncident(randomUUID());

        expect(await migrateUp(other.pool, all)).toEqual([name]);
        const rows = (await q<{ id: string; source_device_id: string | null; updated_at: Date }>("SELECT id, source_device_id, updated_at FROM incidents")).rows;
        const byId = new Map(rows.map((r) => [r.id, r]));
        expect(byId.get(i1)!.source_device_id).toBe(deviceB);
        expect(byId.get(i2)!.source_device_id).toBe(deviceB);
        expect(byId.get(i3)!.source_device_id).toBeNull();
        expect(rows.map((r) => r.updated_at.toISOString())).toEqual(rows.map(() => "2026-12-01T00:00:00.000Z"));
        const col = await q("SELECT is_nullable, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'incidents' AND column_name = 'source_device_id'");
        expect(col.rows).toEqual([{ is_nullable: "YES", data_type: "uuid" }]);
        const indexes = async () =>
          (await q<{ indexname: string; indexdef: string }>("SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'incidents' AND indexname LIKE 'incidents_source_%' ORDER BY indexname")).rows.map(
            (r) => [r.indexname, r.indexdef.replace(/^.* USING btree /, "")],
          );
        expect(await indexes()).toEqual([["incidents_source_device_id_source_event_id_key", "(source_device_id, source_event_id)"]]);
        // 트리거는 다시 켜져 있습니다.
        await q("UPDATE incidents SET dispatch_check_count = 1 WHERE id = $1", [i3]);
        expect((await q<{ updated_at: Date }>("SELECT updated_at FROM incidents WHERE id = $1", [i3])).rows[0]!.updated_at.toISOString()).not.toBe("2026-12-01T00:00:00.000Z");

        expect(await migrateDown(other.pool, 1, all)).toEqual([name]);
        expect(await indexes()).toEqual([["incidents_source_event_id_key", "(source_event_id)"]]);
        const gone = await q("SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'source_device_id'");
        expect(gone.rowCount).toBe(0);
        expect((await q("SELECT 1 FROM incidents")).rowCount).toBe(3);
      } finally {
        await other.drop();
      }
    }, 30_000);
    it("섀도 낙상 기록 마이그레이션(#612)은 shadow_fall_records 표 하나를 07장 4-3의 칸·유일 조건·색인으로 만들고, 되돌리면 표만 지운다", async () => {
      const other = await createTempDatabase(TEST_DB_URL as string);
      try {
        const name = "202612141500_shadow_fall_records";
        const all = (await loadMigrations()).filter((m) => m.name <= name);
        await migrateUp(other.pool, all.filter((m) => m.name !== name));
        const q = <T extends pg.QueryResultRow>(text: string) => other.pool.query<T>(text);
        const tablesNow = async () => (await q<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name")).rows.map((r) => r.table_name);
        const before = await tablesNow();
        expect(before).not.toContain("shadow_fall_records");

        expect(await migrateUp(other.pool, all)).toEqual([name]);
        expect(await tablesNow()).toEqual([...before, "shadow_fall_records"].sort());
        const cols = await q<{ column_name: string; type: string; is_nullable: string }>(
          `SELECT c.column_name, format_type(a.atttypid, a.atttypmod) AS type, c.is_nullable
             FROM information_schema.columns c
             JOIN pg_attribute a ON a.attrelid = 'public.shadow_fall_records'::regclass AND a.attname = c.column_name
            WHERE c.table_schema = 'public' AND c.table_name = 'shadow_fall_records' ORDER BY c.column_name`,
        );
        // 07장 4-3: id, event_id(유일), device_id·recipient_id, exceeded_at, sent_at·received_at, model_version, score numeric(4,3), config_version + 기본 칸(규약 9)
        expect(cols.rows.map((r) => `${r.column_name} ${r.type}${r.is_nullable === "NO" ? " not null" : ""}`)).toEqual([
          "config_version text not null",
          "created_at timestamp with time zone not null",
          "device_id uuid not null",
          "event_id uuid not null",
          "exceeded_at timestamp with time zone not null",
          "id uuid not null",
          "model_version text not null",
          "received_at timestamp with time zone not null",
          "recipient_id uuid not null",
          "score numeric(4,3) not null",
          "sent_at timestamp with time zone not null",
          "updated_at timestamp with time zone not null",
        ]);
        const constraints = await q<{ conname: string; def: string }>(
          "SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.shadow_fall_records'::regclass ORDER BY conname",
        );
        expect(constraints.rows.map((r) => [r.conname, r.def])).toEqual([
          ["shadow_fall_records_device_id_devices_id_fk", "FOREIGN KEY (device_id) REFERENCES devices(id)"],
          ["shadow_fall_records_event_id_key", "UNIQUE (event_id)"],
          ["shadow_fall_records_pkey", "PRIMARY KEY (id)"],
          ["shadow_fall_records_recipient_id_recipients_id_fk", "FOREIGN KEY (recipient_id) REFERENCES recipients(id)"],
          ["shadow_fall_records_score_range_check", "CHECK (((score >= (0)::numeric) AND (score <= (1)::numeric)))"],
        ]);
        const indexes = await q<{ indexname: string; indexdef: string }>("SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'shadow_fall_records' ORDER BY indexname");
        expect(indexes.rows.find((r) => r.indexname === "shadow_fall_records_device_id_received_at_idx")?.indexdef).toContain("(device_id, received_at)");
        const trigger = await q("SELECT 1 FROM pg_trigger WHERE tgname = 'shadow_fall_records_set_updated_at'");
        expect(trigger.rowCount).toBe(1);

        expect(await migrateDown(other.pool, 1, all)).toEqual([name]);
        expect(await tablesNow()).toEqual(before);
      } finally {
        await other.drop();
      }
    }, 30_000);
    it("설정 버전 보관 마이그레이션(#95)은 detection_config_versions 표 하나를 버전 유일 조건·프로필 제약으로 만들고, 되돌리면 표만 지운다", async () => {
      const other = await createTempDatabase(TEST_DB_URL as string);
      try {
        const name = "202612141610_detection_config_versions";
        const all = (await loadMigrations()).filter((m) => m.name <= name);
        await migrateUp(other.pool, all.filter((m) => m.name !== name));
        const tablesNow = async () =>
          (await other.pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name")).rows.map((r) => r.table_name);
        const before = await tablesNow();
        expect(await migrateUp(other.pool, all)).toEqual([name]);
        expect(await tablesNow()).toEqual([...before, "detection_config_versions"].sort());
        const insert = (version: string, profile: string) =>
          other.pool.query("INSERT INTO detection_config_versions (config_version, profile, values, activated_at) VALUES ($1, $2, '{}'::jsonb, now())", [version, profile]);
        await insert("v1", "operation");
        expect(await pgErrorCode(insert("v1", "demo"))).toBe("23505");
        expect(await pgErrorCode(insert("v2", "staging"))).toBe("23514");
        expect(await migrateDown(other.pool, 1, all)).toEqual([name]);
        expect(await tablesNow()).toEqual(before);
      } finally {
        await other.drop();
      }
    }, 30_000);
    it("민감도 묶음 마이그레이션(#673)은 fall_sensitivity_settings 표 하나를 한 줄·묶음 이름 제약으로 만들고, 되돌리면 표만 지운다", async () => {
      const other = await createTempDatabase(TEST_DB_URL as string);
      try {
        const name = "202612151600_fall_sensitivity_settings";
        const all = (await loadMigrations()).filter((m) => m.name <= name);
        await migrateUp(other.pool, all.filter((m) => m.name !== name));
        const tablesNow = async () =>
          (await other.pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name")).rows.map((r) => r.table_name);
        const before = await tablesNow();
        expect(await migrateUp(other.pool, all)).toEqual([name]);
        expect(await tablesNow()).toEqual([...before, "fall_sensitivity_settings"].sort());
        // 처음 줄을 넣지 않습니다(줄이 없으면 처음 값 normal).
        expect((await other.pool.query("SELECT 1 FROM fall_sensitivity_settings")).rowCount).toBe(0);
        const [admin] = (
          await other.pool.query<{ id: string }>(
            "INSERT INTO users (login_id, password_hash, name, phone_enc, role, status, terms_version, terms_agreed_at) VALUES ('fs-admin@example.test', 'argon2id$test', '가상관리자', 'x', 'ADMIN', 'ACTIVE', 'v1', now()) RETURNING id",
          )
        ).rows;
        const insert = (preset: string, singleton = true) =>
          other.pool.query("INSERT INTO fall_sensitivity_settings (singleton, preset, updated_by) VALUES ($1, $2, $3)", [singleton, preset, admin!.id]);
        await insert("high");
        expect(await pgErrorCode(insert("low"))).toBe("23505"); // 두 번째 줄
        expect(await pgErrorCode(insert("low", false))).toBe("23514"); // singleton 거짓
        await other.pool.query("DELETE FROM fall_sensitivity_settings");
        expect(await pgErrorCode(insert("max"))).toBe("23514");
        expect(await pgErrorCode(other.pool.query("INSERT INTO fall_sensitivity_settings (preset, updated_by) VALUES ('high', gen_random_uuid())"))).toBe("23503");
        expect(await migrateDown(other.pool, 1, all)).toEqual([name]);
        expect(await tablesNow()).toEqual(before);
      } finally {
        await other.drop();
      }
    }, 30_000);

    it("갱신 토큰 교체 마이그레이션(#640)은 기존 행마다 새 세션 묶음과 만든 시각을 로그인 시각으로 채우고 수정 시각은 그대로 두며, 되돌리면 칸과 색인만 지운다", async () => {
      const other = await createTempDatabase(TEST_DB_URL as string);
      try {
        const name = "202612151700_refresh_token_rotation";
        const all = (await loadMigrations()).filter((m) => m.name <= name);
        await migrateUp(other.pool, all.filter((m) => m.name !== name));
        const user = await other.pool.query<{ id: string }>(
          "INSERT INTO users (login_id, password_hash, name, phone_enc, role, status, terms_version, terms_agreed_at) VALUES ('rotation-user', 'x', '가상', 'x', 'CARE_WORKER', 'ACTIVE', 'v1', now()) RETURNING id",
        );
        const userId = user.rows[0]!.id;
        for (const [hash, created] of [["h1", "2026-12-01T09:00:00+09:00"], ["h2", "2026-12-10T09:00:00+09:00"]]) {
          await other.pool.query("INSERT INTO refresh_tokens (user_id, token_hash, expires_at, created_at, updated_at) VALUES ($1, $2, now() + interval '1 day', $3, $3)", [userId, hash, created]);
        }
        const columns = async () =>
          (await other.pool.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'refresh_tokens' ORDER BY column_name")).rows.map((r) => r.column_name);
        const indexes = async () =>
          (await other.pool.query<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE tablename = 'refresh_tokens' AND indexname LIKE '%_idx' ORDER BY indexname")).rows.map((r) => r.indexname);
        const before = await columns();
        expect(await indexes()).toEqual([]);

        expect(await migrateUp(other.pool, all)).toEqual([name]);
        expect(await columns()).toEqual([...before, "rotated_at", "session_id", "session_started_at"].sort());
        expect(await indexes()).toEqual(["refresh_tokens_session_id_idx", "refresh_tokens_token_hash_idx"]);
        const rows = (
          await other.pool.query<{ session_id: string; same_start: boolean; same_updated: boolean; rotated_at: Date | null }>(
            "SELECT session_id, session_started_at = created_at AS same_start, updated_at = created_at AS same_updated, rotated_at FROM refresh_tokens ORDER BY token_hash",
          )
        ).rows;
        expect(rows).toHaveLength(2);
        expect(rows[0]!.session_id).not.toBe(rows[1]!.session_id);
        expect(rows.every((r) => r.same_start && r.same_updated && r.rotated_at === null)).toBe(true);
        // 새 행은 기본값으로 새 묶음과 지금 시각을 받습니다(로그인).
        const inserted = await other.pool.query<{ fresh: boolean }>(
          "INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, 'h3', now() + interval '1 day') RETURNING session_started_at > now() - interval '1 minute' AS fresh",
          [userId],
        );
        expect(inserted.rows[0]!.fresh).toBe(true);

        expect(await migrateDown(other.pool, 1, all)).toEqual([name]);
        expect(await columns()).toEqual(before);
        expect(await indexes()).toEqual([]);
        expect((await other.pool.query("SELECT 1 FROM refresh_tokens")).rowCount).toBe(3);
      } finally {
        await other.drop();
      }
    }, 30_000);
  });

  describe("Drizzle 스키마와 SQL이 같다", () => {
    it("표 목록이 같다", async () => {
      expect(await publicTables()).toEqual(tables.map((t) => getTableName(t)).sort());
    });

    it("컬럼 이름·타입·null 허용이 같다", async () => {
      const { rows } = await tmp.pool.query<{ table_name: string; column_name: string; type: string; is_nullable: string }>(
        `SELECT c.table_name, c.column_name, format_type(a.atttypid, a.atttypmod) AS type, c.is_nullable
           FROM information_schema.columns c
           JOIN pg_attribute a ON a.attrelid = ('public.' || c.table_name)::regclass AND a.attname = c.column_name
          WHERE c.table_schema = 'public'
            AND c.table_name IN (SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE')`,
      );
      const actual = rows.map((r) => `${r.table_name}.${r.column_name} ${r.type}${r.is_nullable === "NO" ? " not null" : ""}`).sort();
      const expected = tables
        .flatMap((t) => {
          const c = getTableConfig(t);
          return c.columns.map((col) => `${c.name}.${col.name} ${pgTypeName(col.getSQLType())}${col.notNull ? " not null" : ""}`);
        })
        .sort();
      expect(actual).toEqual(expected);
    });

    it("상태 컬럼의 허용 값 제약이 contracts의 enum 값과 같다", async () => {
      const { rows } = await tmp.pool.query<{ name: string; def: string }>(
        "SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'c' AND connamespace = 'public'::regnamespace",
      );
      const defs = new Map(rows.map((r) => [r.name, r.def]));
      let checked = 0;
      for (const t of tables) {
        const c = getTableConfig(t);
        for (const col of c.columns) {
          const allowed = (col as { enumValues?: string[] }).enumValues;
          if (!allowed?.length) continue;
          const def = defs.get(`${c.name}_${col.name}_check`);
          expect(def, `${c.name}.${col.name}`).toBeDefined();
          const inDb = [...(def ?? "").matchAll(/'([^']+)'::text/g)].map((m) => m[1]).sort();
          expect(inDb, `${c.name}.${col.name}`).toEqual([...allowed].sort());
          checked++;
        }
      }
      expect(checked).toBeGreaterThan(40);
    });
  });

  // ── 고정 데이터 ──────────────────────────────────────────────────────────
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });

  async function agency() {
    const [row] = await db
      .insert(schema.agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    return row!;
  }

  async function user(agencyId: string, role: "CARE_WORKER" | "SOCIAL_WORKER" = "CARE_WORKER") {
    const [row] = await db
      .insert(schema.users)
      .values({
        loginId: `user-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: "테스트 담당자",
        phoneEnc: await cipher.encrypt("phone", "010-0000-0000"),
        role,
        status: "ACTIVE",
        agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    return row!;
  }

  async function recipient(agencyId: string, plain = { address: "어딘가 1-1", phone: "010-1111-2222", contacts: "[]", health: "고혈압" }) {
    const [row] = await db
      .insert(schema.recipients)
      .values({
        recipientCode: `R-${randomUUID()}`,
        name: "테스트 대상자",
        birthDate: "1940-01-01",
        gender: "F",
        addressRegion: "서울특별시 종로구 테스트동",
        addressDetailEnc: await cipher.encrypt("address", plain.address),
        phoneEnc: await cipher.encrypt("phone", plain.phone),
        agencyId,
        careGroup: "GENERAL",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: await cipher.encrypt("contact", plain.contacts),
        healthNotesEnc: await cipher.encrypt("health", plain.health),
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .returning();
    return row!;
  }

  async function device(recipientId: string) {
    const [row] = await db
      .insert(schema.devices)
      .values({ recipientId, location: "BEDROOM", label: "안방", status: "ACTIVE", tokenId: randomUUID(), appVersion: "0.1.0" })
      .returning();
    return row!;
  }

  type IncidentStatus = (typeof schema.incidents.$inferInsert)["status"];
  async function incident(recipientId: string, status: IncidentStatus, overrides: Partial<typeof schema.incidents.$inferInsert> = {}) {
    const [row] = await db
      .insert(schema.incidents)
      .values({
        displayNo: `FALL-20261207-${randomUUID().slice(0, 8)}`,
        recipientId,
        type: "FALL",
        status,
        escalationMode: "CHAIN",
        isTest: true,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: new Date(),
        receivedAt: new Date(),
        ...overrides,
      })
      .returning();
    return row!;
  }

  async function world() {
    const a = await agency();
    const u = await user(a.id);
    const r = await recipient(a.id);
    return { a, u, r };
  }

  describe("유일 제약 (7장 5)", () => {
    it("incidents (source_device_id, source_event_id): 같은 기기의 같은 이벤트 번호만 막고, 다른 기기나 기기가 없는 사건은 막지 않는다", async () => {
      const { r } = await world();
      const a = await device(r.id);
      const b = await device(r.id);
      const sourceEventId = randomUUID();
      await incident(r.id, "RESOLVED", { sourceDeviceId: a.id, sourceEventId });
      expect(await pgErrorCode(incident(r.id, "RESOLVED", { sourceDeviceId: a.id, sourceEventId }))).toBe("23505");
      await incident(r.id, "RESOLVED", { sourceDeviceId: b.id, sourceEventId });
      // 도움 요청처럼 기기가 없는 사건(null)은 유일 검사에서 서로 겹치지 않습니다(7장 4-4).
      await incident(r.id, "RESOLVED", { sourceDeviceId: null, sourceEventId });
      await incident(r.id, "RESOLVED", { sourceDeviceId: null, sourceEventId });
    });

    it("incidents.display_no", async () => {
      const { r } = await world();
      await incident(r.id, "RESOLVED", { displayNo: "FALL-20261207-0001" });
      expect(await pgErrorCode(incident(r.id, "RESOLVED", { displayNo: "FALL-20261207-0001" }))).toBe("23505");
    });

    it("대상자별로 NOTIFYING_1ST·NOTIFYING_2ND 사건은 하나만 만들 수 있다", async () => {
      const { r } = await world();
      await incident(r.id, "NOTIFYING_1ST");
      expect(await pgErrorCode(incident(r.id, "NOTIFYING_2ND"))).toBe("23505");
      expect(await pgErrorCode(incident(r.id, "NOTIFYING_1ST"))).toBe("23505");
    });

    it("회복 확인 대기·119 전환·종료 사건은 진행 중 사건 제약에서 빠진다", async () => {
      const { r } = await world();
      await incident(r.id, "RECOVERY_PENDING");
      await incident(r.id, "ESCALATED_119");
      await incident(r.id, "RESOLVED");
      await incident(r.id, "NOTIFYING_1ST");
      // 다른 대상자는 따로 셉니다.
      const other = await recipient(r.agencyId);
      await incident(other.id, "NOTIFYING_1ST");
    });

    it("모의 낙상의 각본과 누른 관리자는 둘 다 있거나 둘 다 없고, 각본은 LYING·RECOVER만이다 (#415)", async () => {
      const { u, r } = await world();
      await incident(r.id, "RESOLVED", { mockFallScenario: "LYING", mockFallRequestedBy: u.id });
      await incident(r.id, "RESOLVED");
      expect(await pgErrorCode(incident(r.id, "RESOLVED", { mockFallScenario: "LYING" }))).toBe("23514");
      expect(await pgErrorCode(incident(r.id, "RESOLVED", { mockFallRequestedBy: u.id }))).toBe("23514");
      expect(await pgErrorCode(incident(r.id, "RESOLVED", { mockFallScenario: "NONE" as never, mockFallRequestedBy: u.id }))).toBe("23514");
      expect(await pgErrorCode(incident(r.id, "RESOLVED", { mockFallScenario: "LYING", mockFallRequestedBy: randomUUID() }))).toBe("23503");
    });

    it("incident_actions.client_request_id", async () => {
      const { u, r } = await world();
      const inc = await incident(r.id, "RESOLVED");
      const action = { incidentId: inc.id, userId: u.id, actionType: "ON_SITE" as const, clientRequestId: randomUUID(), actedAt: new Date() };
      await db.insert(schema.incidentActions).values(action);
      expect(await pgErrorCode(db.insert(schema.incidentActions).values(action))).toBe("23505");
    });

    it("emergency_calls.incident_id", async () => {
      const { r } = await world();
      const inc = await incident(r.id, "ESCALATED_119");
      const enc = await createFieldCipher({ kind: "local", service: "worker", key: randomBytes(32) }).encrypt("emergency_call", "{}");
      const call = { incidentId: inc.id, trigger: "NO_RESPONSE" as const, payloadEnc: enc };
      await db.insert(schema.emergencyCalls).values(call);
      expect(await pgErrorCode(db.insert(schema.emergencyCalls).values(call))).toBe("23505");
    });

    it("live_rooms.incident_id", async () => {
      const { r } = await world();
      const inc = await incident(r.id, "RESOLVED");
      const room = { incidentId: inc.id, roomName: randomUUID(), openedAt: new Date(), expiresAt: new Date(), isVideoEnabled: false };
      await db.insert(schema.liveRooms).values(room);
      expect(await pgErrorCode(db.insert(schema.liveRooms).values(room))).toBe("23505");
    });

    it("processed_messages.idempotency_key", async () => {
      const row = { idempotencyKey: `ESCALATION_TIMER:${randomUUID()}`, messageType: "ESCALATION_TIMER" };
      await db.insert(schema.processedMessages).values(row);
      expect(await pgErrorCode(db.insert(schema.processedMessages).values(row))).toBe("23505");
    });

    it("notification_events (notification_id, status)", async () => {
      const { u, r } = await world();
      const inc = await incident(r.id, "RESOLVED");
      const [n] = await db
        .insert(schema.notifications)
        .values({ userId: u.id, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId: inc.id, step: 1, status: "SENT", title: "t", body: "b" })
        .returning();
      const ev = { notificationId: n!.id, status: "DELIVERED" as const, occurredAt: new Date(), source: "APP" as const };
      await db.insert(schema.notificationEvents).values(ev);
      expect(await pgErrorCode(db.insert(schema.notificationEvents).values(ev))).toBe("23505");
      await db.insert(schema.notificationEvents).values({ ...ev, status: "READ" });
    });

    it("recipient_assignments: 대상자마다 1차·2차는 1명씩, 같은 담당자는 한 번", async () => {
      const { a, u, r } = await world();
      const u2 = await user(a.id);
      const u3 = await user(a.id);
      await db.insert(schema.recipientAssignments).values({ recipientId: r.id, userId: u.id, alertPriority: 1 });
      expect(await pgErrorCode(db.insert(schema.recipientAssignments).values({ recipientId: r.id, userId: u2.id, alertPriority: 1 }))).toBe("23505");
      expect(await pgErrorCode(db.insert(schema.recipientAssignments).values({ recipientId: r.id, userId: u.id, alertPriority: null }))).toBe("23505");
      await db.insert(schema.recipientAssignments).values({ recipientId: r.id, userId: u2.id, alertPriority: 2 });
      // 알림 순서가 없는 담당자는 여럿일 수 있습니다.
      await db.insert(schema.recipientAssignments).values({ recipientId: r.id, userId: u3.id, alertPriority: null });
      expect(await pgErrorCode(db.insert(schema.recipientAssignments).values({ recipientId: r.id, userId: (await user(a.id)).id, alertPriority: 3 }))).toBe(
        "23514",
      );
    });

    it("reports (type, recipient_id, report_date)", async () => {
      const { r } = await world();
      const report = { type: "DAILY" as const, recipientId: r.id, reportDate: "2026-12-07", status: "GENERATING" as const, isTest: true };
      await db.insert(schema.reports).values(report);
      expect(await pgErrorCode(db.insert(schema.reports).values(report))).toBe("23505");
    });

    it("reports.incident_id", async () => {
      const { r } = await world();
      const inc = await incident(r.id, "RESOLVED");
      const report = { type: "INCIDENT" as const, recipientId: r.id, incidentId: inc.id, status: "GENERATING" as const, isTest: true };
      await db.insert(schema.reports).values(report);
      expect(await pgErrorCode(db.insert(schema.reports).values(report))).toBe("23505");
    });

    it("activity_batches (device_id, hour_start)", async () => {
      const { r } = await world();
      const d = await device(r.id);
      const batch = { deviceId: d.id, recipientId: r.id, hourStart: new Date("2026-12-07T01:00:00Z"), buckets: [] };
      await db.insert(schema.activityBatches).values(batch);
      expect(await pgErrorCode(db.insert(schema.activityBatches).values(batch))).toBe("23505");
    });

    it("shadow_fall_records.event_id (#612)", async () => {
      const { r } = await world();
      const d = await device(r.id);
      const at = new Date("2026-12-14T03:12:08Z");
      const record = { eventId: randomUUID(), deviceId: d.id, recipientId: r.id, exceededAt: at, sentAt: at, receivedAt: at, modelVersion: "3f9c0a1b7d2e", score: 0.71, configVersion: "v1" };
      await db.insert(schema.shadowFallRecords).values(record);
      expect(await pgErrorCode(db.insert(schema.shadowFallRecords).values(record))).toBe("23505");
      // 점수는 0~1만 (06장 3-1). 범위 밖은 DB도 막습니다.
      expect(await pgErrorCode(db.insert(schema.shadowFallRecords).values({ ...record, eventId: randomUUID(), score: 1.5 }))).toBe("23514");
    });

    it("audit_logs.event_id", async () => {
      const log = { eventId: randomUUID(), actorType: "SYSTEM" as const, action: "TEST", result: "OK", occurredAt: new Date() };
      await db.insert(schema.auditLogs).values(log);
      expect(await pgErrorCode(db.insert(schema.auditLogs).values(log))).toBe("23505");
    });

    it("job_runs (job_name, run_date)", async () => {
      const run = { jobName: "daily-report", runDate: "2026-12-07", startedAt: new Date() };
      await db.insert(schema.jobRuns).values(run);
      expect(await pgErrorCode(db.insert(schema.jobRuns).values(run))).toBe("23505");
    });

    it("users.login_id, recipients.recipient_code, push_tokens.fcm_token", async () => {
      const { u, r } = await world();
      expect(await pgErrorCode(db.update(schema.users).set({ loginId: u.loginId }).where(eq(schema.users.id, (await user(r.agencyId)).id)))).toBe("23505");
      expect(
        await pgErrorCode(db.update(schema.recipients).set({ recipientCode: r.recipientCode }).where(eq(schema.recipients.id, (await recipient(r.agencyId)).id))),
      ).toBe("23505");
      const token = { userId: u.id, fcmToken: randomUUID(), platform: "android", isNotificationEnabled: true, isEmergencyChannelEnabled: true };
      await db.insert(schema.pushTokens).values(token);
      expect(await pgErrorCode(db.insert(schema.pushTokens).values(token))).toBe("23505");
    });
  });

  describe("허용 값 제약", () => {
    it("상태 컬럼에 enum 밖의 값을 넣으면 실패한다", async () => {
      const { r } = await world();
      const inc = await incident(r.id, "RESOLVED");
      const bad = "DETECTED"; // 쓰지 않는 상태 (풀스택 결정 2026-12-04)
      expect(await pgErrorCode(tmp.pool.query("UPDATE incidents SET status = $1 WHERE id = $2", [bad, inc.id]))).toBe("23514");
      expect(await pgErrorCode(tmp.pool.query("UPDATE incidents SET timer_phase = 'REALERT' WHERE id = $1", [inc.id]))).toBe("23514");
      expect(await pgErrorCode(tmp.pool.query("UPDATE users SET role = 'ROOT' WHERE agency_id = $1", [r.agencyId]))).toBe("23514");
    });

    it("푸시 토큰과 보고서 전달은 수신자를 정확히 하나만 가진다", async () => {
      const { u, r } = await world();
      const token = { fcmToken: randomUUID(), platform: "android", isNotificationEnabled: true, isEmergencyChannelEnabled: true };
      expect(await pgErrorCode(db.insert(schema.pushTokens).values(token))).toBe("23514");
      expect(await pgErrorCode(db.insert(schema.pushTokens).values({ ...token, userId: u.id, recipientDeviceId: randomUUID() }))).toBe("23514");
      const [rep] = await db.insert(schema.reports).values({ type: "DAILY", recipientId: r.id, reportDate: "2026-12-06", status: "APPROVED", isTest: true }).returning();
      const delivery = { reportId: rep!.id, audience: "AGENCY" as const, channel: "EMAIL" as const, status: "PENDING" as const };
      expect(await pgErrorCode(db.insert(schema.reportDeliveries).values(delivery))).toBe("23514");
      await db.insert(schema.reportDeliveries).values({ ...delivery, agencyId: r.agencyId });
    });
  });

  describe("암호화 컬럼", () => {
    it("_enc 컬럼에 평문이 저장되지 않고, 같은 purpose로만 되돌릴 수 있다", async () => {
      const plain = { address: "테스트로 123 101동 202호", phone: "010-9876-5432", contacts: '[{"name":"보호자","phone":"010-1357-2468"}]', health: "당뇨, 고혈압" };
      const a = await agency();
      const r = await recipient(a.id, plain);
      const { rows } = await tmp.pool.query<Record<string, string>>(
        "SELECT address_detail_enc, phone_enc, emergency_contacts_enc, health_notes_enc FROM recipients WHERE id = $1",
        [r.id],
      );
      const raw = JSON.stringify(rows[0]);
      for (const value of [plain.address, plain.phone, "010-1357-2468", "당뇨", "123"]) expect(raw).not.toContain(value);
      expect(await cipher.decrypt("address", rows[0]!.address_detail_enc!)).toBe(plain.address);
      expect(await cipher.decrypt("contact", rows[0]!.emergency_contacts_enc!)).toBe(plain.contacts);
      await expect(cipher.decrypt("phone", rows[0]!.address_detail_enc!)).rejects.toThrow();
    });
  });

  describe("지우지 않는 표", () => {
    it("사건·알림·보고서·감사 로그는 삭제할 수 없고 감사 로그는 고칠 수 없다", async () => {
      const { r } = await world();
      const inc = await incident(r.id, "RESOLVED");
      expect(await pgErrorCode(db.delete(schema.incidents).where(eq(schema.incidents.id, inc.id)))).toBe("23001");
      const eventId = randomUUID();
      await db.insert(schema.auditLogs).values({ eventId, actorType: "SYSTEM", action: "TEST", result: "OK", occurredAt: new Date() });
      expect(await pgErrorCode(db.update(schema.auditLogs).set({ result: "CHANGED" }).where(eq(schema.auditLogs.eventId, eventId)))).toBe("23001");
      expect(await pgErrorCode(db.delete(schema.auditLogs).where(eq(schema.auditLogs.eventId, eventId)))).toBe("23001");
    });

    it("updated_at은 수정할 때 DB 시각으로 바뀐다", async () => {
      const { r } = await world();
      const inc = await incident(r.id, "NOTIFYING_1ST");
      await tmp.pool.query("UPDATE incidents SET updated_at = '2000-01-01Z' WHERE id = $1", [inc.id]);
      const { rows } = await tmp.pool.query<{ updated_at: Date }>("SELECT updated_at FROM incidents WHERE id = $1", [inc.id]);
      expect(rows[0]!.updated_at.getUTCFullYear()).toBeGreaterThan(2000);
    });
  });

  describe("색인 (7장 5)", () => {
    it("주기 점검·목록·중복 판정·아웃박스 색인이 있다", async () => {
      const { rows } = await tmp.pool.query<{ indexname: string; indexdef: string }>("SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'");
      const byName = new Map(rows.map((r) => [r.indexname, r.indexdef]));
      expect(byName.get("incidents_timer_due_at_open_idx")).toContain("WHERE (status <> ALL");
      expect(byName.get("incidents_recipient_id_detected_at_idx")).toContain("(recipient_id, detected_at)");
      expect(byName.get("visit_logs_recipient_id_visit_date_idx")).toContain("(recipient_id, visit_date)");
      expect(byName.get("outbox_messages_unpublished_idx")).toContain("WHERE (published_at IS NULL)");
      expect(byName.get("shadow_fall_records_device_id_received_at_idx")).toContain("(device_id, received_at)");
    });
  });
});
