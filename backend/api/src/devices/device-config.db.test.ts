import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DeviceCalibrationResponse, DeviceConfigResponse, DeviceShadowModelResponse } from "@ai-care/contracts";
import { createLogger, loadAppliedConfig } from "@ai-care/shared";
import { createOutbox } from "@ai-care/shared/queue";
import { migrateUp, schema } from "@ai-care/shared/db";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { activateDetectionConfig, fallConfigOfStored, findConfigVersionValues } from "./device-config.js";
import { createDeviceTokenVerifier, signDeviceToken } from "./device-token.js";

// 감지 설정 API와 설정 버전 보관을 실제 PostgreSQL로 확인합니다(이슈 #95). `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 토큰 발급(#96)이 뒤라 기기 행과 `devices.token_id`를 직접 넣습니다(이슈 #95 지킬 것).

const TEST_DB_URL = process.env.TEST_DB_URL;
const SECRET = randomBytes(24).toString("hex");
const { agencies, detectionConfigVersions, devices, incidents, recipients } = schema;

// 시뮬레이터(`tools/device-simulator`)는 api의 의존이 아니라 파일 경로로 불러옵니다(seed/simulator-compat.test.ts와 같은 방식).
const simulatorFile = (name: string) => fileURLToPath(new URL(`../../../../tools/device-simulator/src/${name}.ts`, import.meta.url));
type SimFetch = (input: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; text(): Promise<string> }>;
interface SimulatorModules {
  api: { createApiClient(options: { baseUrl: string; deviceId: string; token: string; fetch: SimFetch }): { postEvent(event: unknown): Promise<{ status: number; incident: { incidentId: string } | null }>; getDeviceConfig(): Promise<unknown> } };
  configVersion: { chooseConfigVersion(api: unknown, option: string | undefined, log: (line: string) => void): Promise<{ configVersion: string; source: string }> };
  events: { buildFallEvent(context: { now: Date; configVersion?: string }): unknown };
}
type Db = ReturnType<typeof drizzle<typeof schema>>;

describe.skipIf(!TEST_DB_URL)("감지 설정 배포 (#95)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  const apps: FastifyInstance[] = [];
  const logger = createLogger({ service: "test", write: () => undefined });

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
  });

  afterAll(async () => {
    for (const app of apps) await app.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  async function world(status: "PREPARING" | "ACTIVE" | "INACTIVE" = "ACTIVE") {
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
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
        liveVideoConsentedAt: new Date(),
        isGuardianAlertEnabled: true,
        status,
      })
      .returning();
    const tokenId = randomUUID();
    const [device] = await db
      .insert(devices)
      .values({ recipientId: recipient!.id, location: "BEDROOM", label: "안방", status: "ACTIVE", tokenId, appVersion: "0.9.0", floorLineY: "0.8" })
      .returning();
    return { deviceId: device!.id, tokenId, token: signDeviceToken({ deviceId: device!.id, tokenId }, SECRET) };
  }

  async function appFor(profile: "operation" | "demo", minSupportedAppVersion: string | null = null) {
    const versions = await activateDetectionConfig(db, loadAppliedConfig({ profile }));
    const app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      deviceConfig: { db, verifyDeviceToken: createDeviceTokenVerifier(SECRET), versions, minSupportedAppVersion },
    });
    apps.push(app);
    return { app, versions };
  }

  const get = (app: FastifyInstance, deviceId: string, token: string | null) =>
    app.inject({ method: "GET", url: `/api/v1/devices/${deviceId}/config`, headers: token ? { authorization: `Bearer ${token}` } : {} });

  it("기기 토큰으로 받은 응답이 계약과 맞고, 서버 시각이 있고, 대상자 이름·주소가 없다", async () => {
    const w = await world();
    const { app, versions } = await appFor("operation", "1.0.0");
    const res = await get(app, w.deviceId, w.token);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json() as { data: unknown; meta: { serverTime?: string; traceId?: string } };
    const data = DeviceConfigResponse.parse(body.data);
    expect(data.configVersion).toBe(versions.current.configVersion);
    expect(data.minSupportedAppVersion).toBe("1.0.0");
    expect(data.device).toEqual({ location: "BEDROOM", label: "안방", floorLineY: 0.8, isDemoModeAllowed: false });
    expect(data.recipient).toEqual({ sleepStart: "22:30", sleepEnd: "06:00", isLiveVideoConsented: true, status: "ACTIVE" });
    expect(typeof body.meta.serverTime).toBe("string");
    expect(Number.isNaN(Date.parse(body.meta.serverTime ?? ""))).toBe(false);
    expect(res.body).not.toContain("가명대상자");
    expect(res.body).not.toContain("테스트동");
    expect(res.body).not.toContain(w.tokenId);
  });

  it("운영 준비 중인 대상자의 기기는 recipient.status가 PREPARING이다 (F-DEV-06 2번, #958)", async () => {
    const w = await world("PREPARING");
    const { app } = await appFor("operation");
    const res = await get(app, w.deviceId, w.token);
    expect(res.statusCode).toBe(200);
    expect(DeviceConfigResponse.parse((res.json() as { data: unknown }).data).recipient.status).toBe("PREPARING");
  });

  describe("바닥 기준선 저장 PUT /devices/{deviceId}/calibration (#174, F-DEV-03)", () => {
    const put = (app: FastifyInstance, deviceId: string, token: string | null, body: unknown) =>
      app.inject({ method: "PUT", url: `/api/v1/devices/${deviceId}/calibration`, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: body as object });
    const code = (res: { json(): unknown }) => (res.json() as { error: { code: string } }).error.code;

    it("저장한 값은 응답으로 돌아오고 감지 설정 응답의 floorLineY로 내려간다", async () => {
      const w = await world();
      const { app } = await appFor("operation", "1.0.0");
      const res = await put(app, w.deviceId, w.token, { floorLineY: 0.65 });
      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      const body = res.json() as { data: unknown; meta: { serverTime?: string } };
      expect(DeviceCalibrationResponse.parse(body.data)).toEqual({ floorLineY: 0.65 });
      expect(typeof body.meta.serverTime).toBe("string");
      const config = DeviceConfigResponse.parse(((await get(app, w.deviceId, w.token)).json() as { data: unknown }).data);
      expect(config.device.floorLineY).toBe(0.65);
      // 다시 저장하면 마지막 값이 이깁니다.
      await put(app, w.deviceId, w.token, { floorLineY: 0 });
      expect(DeviceConfigResponse.parse(((await get(app, w.deviceId, w.token)).json() as { data: unknown }).data).device.floorLineY).toBe(0);
    });

    it.each([[-0.01], [1.01], [82], ["0.8"], [null]])("0~1 범위 밖이거나 숫자가 아닌 값(%j)은 400 VALIDATION_FAILED이고 저장하지 않는다", async (value) => {
      const w = await world();
      const { app } = await appFor("operation", "1.0.0");
      const res = await put(app, w.deviceId, w.token, { floorLineY: value });
      expect([res.statusCode, code(res)]).toEqual([400, "VALIDATION_FAILED"]);
      const [row] = await db.select({ y: devices.floorLineY }).from(devices).where(eq(devices.id, w.deviceId));
      expect(row!.y).toBe("0.8");
    });

    it("토큰이 없거나 다른 기기 것이면 401 AUTH_TOKEN_INVALID, 폐기된 기기는 401 DEVICE_TOKEN_REVOKED이고 저장하지 않는다", async () => {
      const w = await world();
      const other = await world();
      const { app } = await appFor("operation", "1.0.0");
      expect([(await put(app, w.deviceId, null, { floorLineY: 0.5 })).statusCode]).toEqual([401]);
      const wrong = await put(app, w.deviceId, other.token, { floorLineY: 0.5 });
      expect([wrong.statusCode, code(wrong)]).toEqual([401, "AUTH_TOKEN_INVALID"]);
      await db.update(devices).set({ status: "REVOKED", revokedAt: new Date() }).where(eq(devices.id, w.deviceId));
      const revoked = await put(app, w.deviceId, w.token, { floorLineY: 0.5 });
      expect([revoked.statusCode, code(revoked)]).toEqual([401, "DEVICE_TOKEN_REVOKED"]);
      const [row] = await db.select({ y: devices.floorLineY }).from(devices).where(eq(devices.id, w.deviceId));
      expect(row!.y).toBe("0.8");
    });
  });

  describe("섀도 모델 받기 GET /devices/{deviceId}/shadow-model (#651, 06장 3-9)", () => {
    const SHA = "0123456789abcdef".repeat(4);
    // 버킷·URL은 가짜 값입니다. 실제 서명은 packages/shared `shadow-model-url.test.ts`가 확인합니다.
    const FAKE_URL = "https://example-shadow-bucket.s3.ap-northeast-2.amazonaws.com/models/fall-shadow/x.onnx?X-Amz-Signature=fake";
    async function shadowApp(modelSha256: string | null) {
      const applied = loadAppliedConfig({ profile: "operation" });
      const withModel = { ...applied, config: { ...applied.config, shadow: { ...applied.config.shadow, model_sha256: modelSha256 } } };
      const versions = await activateDetectionConfig(db, withModel);
      const app = await buildApp({
        logger,
        checkDatabase: async () => undefined,
        deviceConfig: {
          db,
          verifyDeviceToken: createDeviceTokenVerifier(SECRET),
          versions,
          minSupportedAppVersion: null,
          modelUrlSigner: { presign: async () => FAKE_URL },
        },
      });
      apps.push(app);
      return { app, versions };
    }
    const getModel = (app: FastifyInstance, deviceId: string, token: string | null) =>
      app.inject({ method: "GET", url: `/api/v1/devices/${deviceId}/shadow-model`, headers: token ? { authorization: `Bearer ${token}` } : {} });

    it("200: URL·sha256, 감지 설정 응답의 modelSha256과 같은 값", async () => {
      const w = await world();
      const { app } = await shadowApp(SHA);
      const res = await getModel(app, w.deviceId, w.token);
      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(DeviceShadowModelResponse.parse((res.json() as { data: unknown }).data)).toEqual({ url: FAKE_URL, sha256: SHA });
      const config = DeviceConfigResponse.parse(((await get(app, w.deviceId, w.token)).json() as { data: unknown }).data);
      expect(config.detection.shadow.modelSha256).toBe(SHA);
    });

    it("401: 토큰 없음·다른 기기·token_id 다름은 AUTH_TOKEN_INVALID, 폐기된 기기는 DEVICE_TOKEN_REVOKED", async () => {
      const w = await world();
      const other = await world();
      const { app } = await shadowApp(SHA);
      const code = (res: { json(): unknown }) => (res.json() as { error: { code: string } }).error.code;
      const none = await getModel(app, w.deviceId, null);
      expect([none.statusCode, code(none)]).toEqual([401, "AUTH_TOKEN_INVALID"]);
      const wrong = await getModel(app, w.deviceId, other.token);
      expect([wrong.statusCode, code(wrong)]).toEqual([401, "AUTH_TOKEN_INVALID"]);
      const stale = await getModel(app, w.deviceId, signDeviceToken({ deviceId: w.deviceId, tokenId: randomUUID() }, SECRET));
      expect([stale.statusCode, code(stale)]).toEqual([401, "AUTH_TOKEN_INVALID"]);
      await db.update(devices).set({ status: "REVOKED", revokedAt: new Date() }).where(eq(devices.id, w.deviceId));
      const revoked = await getModel(app, w.deviceId, w.token);
      expect([revoked.statusCode, code(revoked)]).toEqual([401, "DEVICE_TOKEN_REVOKED"]);
    });

    it("404 RESOURCE_NOT_FOUND: 지금 설정의 해시가 null", async () => {
      const w = await world();
      const { app } = await shadowApp(null);
      const res = await getModel(app, w.deviceId, w.token);
      expect(res.statusCode).toBe(404);
      expect((res.json() as { error: { code: string } }).error.code).toBe("RESOURCE_NOT_FOUND");
    });

    it("모델 해시가 바뀌면 설정 버전도 바뀌고, 바꾸기 전 버전이 직전 버전으로 남는다", async () => {
      const before = await shadowApp(null);
      const after = await shadowApp(SHA);
      expect(after.versions.current.configVersion).not.toBe(before.versions.current.configVersion);
      expect(after.versions.previous?.configVersion).toBe(before.versions.current.configVersion);
    });
  });

  it("최소 지원 버전보다 낮은 앱(0.9.0)에도 같은 응답을 준다(감지를 멈추지 않음)", async () => {
    const w = await world();
    const { app } = await appFor("operation", "9.0.0");
    const res = await get(app, w.deviceId, w.token);
    expect(res.statusCode).toBe(200);
    expect((res.json() as { data: { minSupportedAppVersion: string } }).data.minSupportedAppVersion).toBe("9.0.0");
  });

  it("토큰이 없거나 다른 기기 것이거나 token_id가 다르면 401, 폐기된 기기는 401 DEVICE_TOKEN_REVOKED", async () => {
    const w = await world();
    const other = await world();
    const { app } = await appFor("operation");
    expect((await get(app, w.deviceId, null)).statusCode).toBe(401);
    const wrong = await get(app, w.deviceId, other.token);
    expect(wrong.statusCode).toBe(401);
    expect((wrong.json() as { error: { code: string } }).error.code).toBe("AUTH_TOKEN_INVALID");
    const stale = signDeviceToken({ deviceId: w.deviceId, tokenId: randomUUID() }, SECRET);
    expect((await get(app, w.deviceId, stale)).statusCode).toBe(401);
    await db.update(devices).set({ status: "REVOKED", revokedAt: new Date() }).where(eq(devices.id, w.deviceId));
    const revoked = await get(app, w.deviceId, w.token);
    expect(revoked.statusCode).toBe(401);
    expect((revoked.json() as { error: { code: string } }).error.code).toBe("DEVICE_TOKEN_REVOKED");
  });

  it("프로필을 demo로 바꿔 켜면 기기가 받는 누움 기준 시간이 시연값이고, 직전(운영) 버전 값을 버전 번호로 꺼낼 수 있다", async () => {
    const w = await world();
    const op = await appFor("operation");
    const dm = await appFor("demo");
    const res = await get(dm.app, w.deviceId, w.token);
    const data = DeviceConfigResponse.parse((res.json() as { data: unknown }).data);
    const demo = loadAppliedConfig({ profile: "demo" }).config;
    expect(data.profile).toBe("demo");
    expect(data.detection.lying.floorStillMin).toBe(demo.lying.floor_still_min);
    expect(data.configVersion).toBe(dm.versions.current.configVersion);
    expect(data.configVersion).not.toBe(op.versions.current.configVersion);

    // 직전 버전 = 지금 버전이 아닌 것 중 가장 늦게 켜진 운영 버전
    expect(dm.versions.previous?.configVersion).toBe(op.versions.current.configVersion);
    const operation = loadAppliedConfig({ profile: "operation" }).config;
    expect(fallConfigOfStored(await findConfigVersionValues(db, op.versions.current.configVersion))).toEqual(operation.fall);
    expect(dm.versions.resolveFallConfig(op.versions.current.configVersion)).toEqual(operation.fall);
    expect(dm.versions.resolveFallConfig(dm.versions.current.configVersion)).toEqual(demo.fall);
    expect(await dm.versions.resolveFallConfig("not-kept")).toBeNull();
  });

  it("시뮬레이터(시연 낙상)는 서버의 지금 설정 버전을 받아 실어, 낙상이 점수 불일치(119 보류)가 되지 않는다 (#95 검토)", async () => {
    const w = await world();
    const applied = loadAppliedConfig({ profile: "demo" });
    const versions = await activateDetectionConfig(db, applied);
    const verifyDeviceToken = createDeviceTokenVerifier(SECRET);
    const app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      deviceConfig: { db, verifyDeviceToken, versions, minSupportedAppVersion: null },
      deviceEvents: {
        db,
        outbox: createOutbox({ db, sqs: { send: async () => undefined }, config: applied.config.outbox, logger }),
        config: applied.config,
        resolveFallConfig: versions.resolveFallConfig,
        verifyDeviceToken,
        sendOpsAlert: async () => ({ status: "SENT", attempts: 1 }),
        logger,
      },
    });
    apps.push(app);
    const sim: SimulatorModules = {
      api: (await import(/* @vite-ignore */ simulatorFile("api"))) as SimulatorModules["api"],
      configVersion: (await import(/* @vite-ignore */ simulatorFile("config-version"))) as SimulatorModules["configVersion"],
      events: (await import(/* @vite-ignore */ simulatorFile("events"))) as SimulatorModules["events"],
    };
    const fetch: SimFetch = async (input, init) => {
      const res = await app.inject({ method: init.method as "GET" | "POST", url: new URL(input).pathname, headers: init.headers, ...(init.body ? { payload: init.body } : {}) });
      return { status: res.statusCode, text: async () => res.body };
    };
    const client = sim.api.createApiClient({ baseUrl: "http://localhost:3000", deviceId: w.deviceId, token: w.token, fetch });
    const choice = await sim.configVersion.chooseConfigVersion(client, undefined, () => undefined);
    expect(choice).toEqual({ configVersion: versions.current.configVersion, source: "SERVER" });

    const sent = await client.postEvent(sim.events.buildFallEvent({ now: new Date(), configVersion: choice.configVersion }));
    expect(sent.status).toBe(201);
    const [incident] = await db.select({ verification: incidents.verification }).from(incidents).where(eq(incidents.id, sent.incident!.incidentId));
    expect(incident?.verification).toBe("OK");
    const [device] = await db.select({ warnings: devices.warnings }).from(devices).where(eq(devices.id, w.deviceId));
    expect(device?.warnings).not.toHaveProperty("CONFIG_STALE");
  });

  it("같은 버전으로 다시 켜면 행을 늘리지 않고 켜진 시각만 고친다. 되돌려 켜면 직전 버전이 바뀐다", async () => {
    const a = await activateDetectionConfig(db, loadAppliedConfig({ profile: "operation" }));
    const b = await activateDetectionConfig(db, loadAppliedConfig({ profile: "demo" }));
    // 같은 파일의 앞 시험(섀도 모델 받기 등)이 다른 버전 행을 남기므로 표 전체 수가 아니라 다시 켜기 전후의 수를 견줍니다.
    const rowsBefore = await db.select({ v: detectionConfigVersions.configVersion }).from(detectionConfigVersions);
    const again = await activateDetectionConfig(db, loadAppliedConfig({ profile: "operation" }));
    expect(again.current.configVersion).toBe(a.current.configVersion);
    expect(again.previous?.configVersion).toBe(b.current.configVersion);
    const rows = await db.select({ v: detectionConfigVersions.configVersion }).from(detectionConfigVersions);
    expect(new Set(rows.map((r) => r.v)).size).toBe(rows.length);
    expect(rows).toHaveLength(rowsBefore.length);
    expect(rows.filter((r) => r.v === a.current.configVersion || r.v === b.current.configVersion)).toHaveLength(2);
  });

  it("관리자가 고른 민감도 묶음이 있으면 켜질 때의 버전과 재계산 값도 그 묶음을 덮은 값이다 (#673)", async () => {
    const applied = loadAppliedConfig({ profile: "operation" });
    const [admin] = await db
      .insert(schema.users)
      .values({ loginId: `a-${randomUUID()}@example.test`, passwordHash: "argon2id$test", name: "가상관리자", phoneEnc: "test-only", role: "ADMIN", status: "ACTIVE", agencyId: null, termsVersion: "v1", termsAgreedAt: new Date() })
      .returning();
    await db.insert(schema.fallSensitivitySettings).values({ preset: "high", updatedBy: admin!.id });
    try {
      const versions = await activateDetectionConfig(db, applied);
      const high = { ...applied.config.fall, ...applied.config.fall_sensitivity.presets.high.fall };
      expect(versions.current.values.fall).toMatchObject({ hip_drop_window_sec: 1.0, require_lying: true });
      expect(versions.resolveFallConfig(versions.current.configVersion)).toEqual(high);
      expect((await versions.currentVersion()).configVersion).toBe(versions.current.configVersion);
    } finally {
      await db.delete(schema.fallSensitivitySettings);
    }
  });
});
