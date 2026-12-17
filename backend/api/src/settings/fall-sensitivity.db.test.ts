import { randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DeviceConfigResponse, FallSensitivityResponse } from "@ai-care/contracts";
import { createLogger, issueAccessToken, loadAppliedConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { buildApp } from "../app.js";
import { activateDetectionConfig, configVersionEntryFor, type DetectionConfigVersions } from "../devices/device-config.js";
import { createDeviceTokenVerifier, signDeviceToken } from "../devices/device-token.js";
import { verifyFallEvent } from "../devices/fall-verification.js";
import { buildMockFallEvent } from "../mock-falls/mock-fall-event.js";

// 이슈 #673(관리자 낙상 감지 민감도 고르기)의 완료 조건을 실제 PostgreSQL로 확인합니다(`TEST_DB_URL`이 있을 때만 돕니다). 계정·기기는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const SECRET = randomBytes(24).toString("hex");
const { agencies, auditLogs, detectionConfigVersions, devices, fallSensitivitySettings, recipients, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type Preset = "sit" | "high" | "normal" | "low";

const URL_PATH = "/api/v1/settings/fall-sensitivity";

describe.skipIf(!TEST_DB_URL)("낙상 감지 민감도 GET·PUT /settings/fall-sensitivity (#673)", () => {
  // 시연 프로필로 띄워, 프로필과 상관없이 묶음이 이기는지 봅니다(시연 프로필 값은 묶음과 다름).
  const applied = loadAppliedConfig({ profile: "demo" });
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let versions: DetectionConfigVersions;
  let adminId: string;
  let adminToken: string;
  let device: { deviceId: string; token: string };

  const tokenOf = (userId: string, role: Role) => issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: applied.config.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role) {
    const [row] = await db
      .insert(users)
      .values({ loginId: `u-${randomUUID()}@example.test`, passwordHash: "argon2id$test", name: `가상${role}`, phoneEnc: "test-only", role, status: "ACTIVE", agencyId: null, termsVersion: "v1", termsAgreedAt: new Date() })
      .returning();
    return row!;
  }

  async function makeDevice() {
    const [agency] = await db.insert(agencies).values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" }).returning();
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: `R-${randomUUID()}`,
        name: "가명대상자",
        birthDate: "1940-01-01",
        gender: "F",
        addressRegion: "테스트동",
        addressDetailEnc: "test-only",
        agencyId: agency!.id,
        careGroup: "GENERAL",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: "test-only",
        sleepStart: "22:30",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .returning();
    const tokenId = randomUUID();
    const [row] = await db.insert(devices).values({ recipientId: recipient!.id, location: "BEDROOM", label: "안방", status: "ACTIVE", tokenId, appVersion: "1.0.0" }).returning();
    return { deviceId: row!.id, token: signDeviceToken({ deviceId: row!.id, tokenId }, SECRET) };
  }

  const put = (body: unknown, token: string | null = adminToken) =>
    app.inject({ method: "PUT", url: URL_PATH, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: body as Record<string, unknown> });
  const getSensitivity = (token: string | null = adminToken) => app.inject({ method: "GET", url: URL_PATH, headers: token ? { authorization: `Bearer ${token}` } : {} });
  const getDeviceConfig = async () => {
    const res = await app.inject({ method: "GET", url: `/api/v1/devices/${device.deviceId}/config`, headers: { authorization: `Bearer ${device.token}` } });
    expect(res.statusCode).toBe(200);
    return DeviceConfigResponse.parse((res.json() as { data: unknown }).data);
  };
  const changes = () => db.select().from(auditLogs).where(eq(auditLogs.action, "ADMIN_FALL_SENSITIVITY_CHANGED")).orderBy(desc(auditLogs.occurredAt));

  beforeAll(async () => {
    dbName = `ai_care_test_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const url = new URL(TEST_DB_URL as string);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    // 정리 때 `DROP DATABASE … WITH (FORCE)`가 닫히는 중인 연결을 끊어도 시험이 실패하지 않게 합니다(#812).
    pool.on("error", () => {});
    await migrateUp(pool);
    db = drizzle(pool, { schema });
    versions = await activateDetectionConfig(db, applied);
    app = await buildApp({
      logger: createLogger({ service: "test", write: () => undefined }),
      checkDatabase: async () => undefined,
      settings: { db, jwtSecret: SECRET, applied },
      deviceConfig: { db, verifyDeviceToken: createDeviceTokenVerifier(SECRET), versions, minSupportedAppVersion: null },
    });
    adminId = (await makeUser("ADMIN")).id;
    adminToken = tokenOf(adminId, "ADMIN");
    device = await makeDevice();
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  it("줄이 없으면 normal이고 감지 설정은 '보통' 값이다(바꾼 사람·시각 null)", async () => {
    expect(await db.select().from(fallSensitivitySettings)).toEqual([]);
    const res = await getSensitivity();
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const data = FallSensitivityResponse.parse(res.json().data);
    expect(data).toMatchObject({ preset: "normal", defaultPreset: "normal", isDefault: true, updatedBy: null, updatedAt: null });
    expect(data.presets.sit.fall.requireLying).toBe(false);
    expect(data.presets.high.fall).toMatchObject({ hipDropWindowSec: 1.0, hipDropRatio: 0.2, torsoChangeWindowSec: 1.5, torsoChangeDeg: 40, stillAfterLyingSec: 5, requireLying: true });
    const config = await getDeviceConfig();
    expect(config.configVersion).toBe(versions.current.configVersion);
    expect(config.detection.fall).toMatchObject({ hipDropWindowSec: 0.5, hipDropRatio: 0.3, torsoChangeWindowSec: 1.0, torsoChangeDeg: 50, stillAfterLyingSec: 30, requireLying: true });
    expect(config.detection.alert.stillConfirmSec).toBe(30);
  });

  it("묶음을 저장하면 감지 설정 응답의 여섯 값·requireLying과 configVersion이 바뀐다(sit이면 requireLying false)", async () => {
    const seen = new Set<string>([(await getDeviceConfig()).configVersion]);
    for (const preset of ["high", "sit", "low", "normal"] as const) {
      const res = await put({ preset });
      expect(res.statusCode).toBe(200);
      const data = FallSensitivityResponse.parse(res.json().data);
      expect(data).toMatchObject({ preset, isDefault: preset === "normal", updatedBy: adminId });
      expect(data.updatedAt).not.toBeNull();
      const config = await getDeviceConfig();
      const values = applied.config.fall_sensitivity.presets[preset];
      expect(config.detection.fall).toMatchObject({
        hipDropWindowSec: values.fall.hip_drop_window_sec,
        hipDropRatio: values.fall.hip_drop_ratio,
        torsoChangeWindowSec: values.fall.torso_change_window_sec,
        torsoChangeDeg: values.fall.torso_change_deg,
        stillAfterLyingSec: values.fall.still_after_lying_sec,
        requireLying: preset !== "sit",
      });
      expect(config.detection.alert.stillConfirmSec).toBe(values.alert.still_confirm_sec);
      // 묶음 밖의 값은 프로필 값 그대로입니다.
      expect(config.detection.lying.torsoAngleDeg).toBe(60);
      expect(config.detection.lying.floorStillMin).toBe(applied.config.lying.floor_still_min);
      expect(config.configVersion).toBe(configVersionEntryFor(applied.config, preset).configVersion);
      if (preset !== "normal") expect(seen.has(config.configVersion)).toBe(false);
      seen.add(config.configVersion);
      // 저장한 버전이 보관에 있습니다.
      const [kept] = await db.select().from(detectionConfigVersions).where(eq(detectionConfigVersions.configVersion, config.configVersion));
      expect(kept?.profile).toBe("demo");
    }
    expect((await db.select().from(fallSensitivitySettings)).length).toBe(1);
  });

  it("다른 파드가 바꾼 묶음도 다음 감지 설정 요청에 바로 반영된다(파드 메모리에 두지 않음)", async () => {
    // 다른 파드의 저장을 흉내 냅니다: 이 파드의 API를 거치지 않고 줄만 바꿉니다.
    await db.update(fallSensitivitySettings).set({ preset: "high", updatedBy: adminId });
    const config = await getDeviceConfig();
    expect(config.detection.fall.hipDropWindowSec).toBe(1.0);
    expect(config.configVersion).toBe(configVersionEntryFor(applied.config, "high").configVersion);
    await put({ preset: "normal" });
  });

  it("관리 표(GET /settings/detection)도 고른 묶음을 덮은 값을 보인다", async () => {
    await put({ preset: "low" });
    const res = await app.inject({ method: "GET", url: "/api/v1/settings/detection", headers: { authorization: `Bearer ${adminToken}` } });
    expect(res.statusCode).toBe(200);
    const items = new Map((res.json().data.items as { key: string; value: unknown }[]).map((item) => [item.key, item.value]));
    expect(items.get("fall.hip_drop_window_sec")).toBe(0.4);
    expect(items.get("alert.still_confirm_sec")).toBe(60);
    expect(items.get("fall.require_lying")).toBe(true);
    expect(items.get("fall_sensitivity.default_preset")).toBe("normal");
    expect([...items.keys()].some((key) => key.startsWith("fall_sensitivity.presets"))).toBe(false);
    await put({ preset: "normal" });
  });

  it("저장마다 감사 로그 ADMIN_FALL_SENSITIVITY_CHANGED가 한 줄 남는다(같은 묶음으로 다시 저장해도)", async () => {
    await put({ preset: "normal" });
    const before = (await changes()).length;
    const first = await put({ preset: "high" });
    const again = await put({ preset: "high" });
    expect([first.statusCode, again.statusCode]).toEqual([200, 200]);
    const rows = await changes();
    expect(rows.length).toBe(before + 2);
    const byTrace = (traceId: string) => rows.find((r) => r.traceId === traceId);
    expect(byTrace(first.json().meta.traceId)).toMatchObject({ actorType: "USER", actorId: adminId, targetType: "SETTINGS", targetId: null, result: "SUCCESS", detail: { previousPreset: "normal", newPreset: "high" } });
    expect(byTrace(again.json().meta.traceId)?.detail).toEqual({ previousPreset: "high", newPreset: "high" });
    // 조회는 ADMIN_SETTINGS_VIEWED로 남깁니다.
    const view = await getSensitivity();
    const [viewed] = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "ADMIN_SETTINGS_VIEWED"), eq(auditLogs.traceId, view.json().meta.traceId)));
    expect(viewed).toMatchObject({ actorId: adminId, targetType: "SETTINGS", targetId: null });
  });

  it("감사 로그를 저장하지 못하면 묶음도 바뀌지 않는다(같은 트랜잭션)", async () => {
    await put({ preset: "normal" });
    // 감사 로그 표에 쓰기를 막아 저장 실패를 만듭니다.
    await pool.query("CREATE OR REPLACE FUNCTION test_block_audit() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'blocked'; END $$ LANGUAGE plpgsql");
    await pool.query("CREATE TRIGGER test_block_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION test_block_audit()");
    try {
      const res = await put({ preset: "sit" });
      expect(res.statusCode).toBe(500);
    } finally {
      await pool.query("DROP TRIGGER test_block_audit ON audit_logs");
      await pool.query("DROP FUNCTION test_block_audit()");
    }
    const [row] = await db.select().from(fallSensitivitySettings);
    expect(row?.preset).toBe("normal");
    expect((await getDeviceConfig()).detection.fall.requireLying).toBe(true);
  });

  it("없는 묶음 이름은 400 FALL_SENSITIVITY_NOT_ALLOWED, 형식 오류는 400 VALIDATION_FAILED이고 둘 다 바꾸지 않고 감사 로그도 없다", async () => {
    await put({ preset: "normal" });
    const before = (await changes()).length;
    for (const preset of ["max", "SIT", "", "demo"]) {
      const res = await put({ preset });
      expect(res.statusCode, preset).toBe(400);
      expect(res.json().error.code).toBe("FALL_SENSITIVITY_NOT_ALLOWED");
    }
    for (const body of [{}, { preset: 1 }, { preset: null }, { preset: "high", extra: true }]) {
      const res = await put(body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_FAILED");
    }
    expect((await changes()).length).toBe(before);
    expect((await db.select().from(fallSensitivitySettings))[0]?.preset).toBe("normal");
  });

  it.each(["CARE_WORKER", "SOCIAL_WORKER", "GUARDIAN"] as const)("%s 계정은 조회·저장 모두 403 AUTH_ROLE_FORBIDDEN이고 바꾸지 않는다", async (role) => {
    const user = await makeUser(role);
    const before = (await changes()).length;
    for (const res of [await getSensitivity(tokenOf(user.id, role)), await put({ preset: "sit" }, tokenOf(user.id, role))]) {
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("AUTH_ROLE_FORBIDDEN");
    }
    expect((await changes()).length).toBe(before);
    expect((await db.select().from(fallSensitivitySettings))[0]?.preset).not.toBe("sit");
  });

  it("토큰이 없으면 401이다", async () => {
    expect((await put({ preset: "high" }, null)).statusCode).toBe(401);
    expect((await getSensitivity(null)).statusCode).toBe(401);
  });

  it("여러 번 바꾼 뒤에도 옛 버전 이벤트의 서버 재계산이 그 버전 값을 쓴다(지금·직전 밖의 버전은 DB 보관에서)", async () => {
    const order: Preset[] = ["high", "low", "sit", "normal"];
    const versionOf: Partial<Record<Preset, string>> = {};
    for (const preset of order) {
      await put({ preset });
      versionOf[preset] = (await getDeviceConfig()).configVersion;
    }
    // 이 파드는 켜질 때(normal) 버전만 메모리에 압니다. high·low·sit 버전은 DB 보관에서 찾아야 합니다.
    for (const preset of ["high", "low", "sit"] as const) {
      const fall = await versions.resolveFallConfig(versionOf[preset]!);
      expect(fall, preset).toEqual({ ...applied.config.fall, ...applied.config.fall_sensitivity.presets[preset].fall });
      const check = verifyFallEvent(buildMockFallEvent({ now: new Date(), configVersion: versionOf[preset]! }), () => fall);
      expect(check.isConfigStale).toBe(false);
      expect(check.reasons).not.toContain("CONFIG_VERSION_UNKNOWN");
    }
    // 켜진 뒤 처음 보는 버전도 보관에 없으면 설정 오래됨입니다.
    expect(await versions.resolveFallConfig("not-kept-version")).toBeNull();
  });
});
