import { randomBytes, randomUUID } from "node:crypto";
import { DeviceRegistrationCodeCreateResponse, DeviceRegistrationResponse } from "@ai-care/contracts";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";
import { createDeviceTokenVerifier } from "./device-token.js";

// 이슈 #96 등록 코드 교환 `POST /devices`를 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 사람·주소·FCM 토큰은 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");

const { agencies, auditLogs, deviceRegistrationCodes, devices, recipients, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: unknown; traceId: string };
  meta?: { traceId: string };
}

describe.skipIf(!TEST_DB_URL)("등록 코드 교환 `POST /devices` (#96)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  let adminToken: string;
  const logLines: string[] = [];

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
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    agencyId = agency!.id;
    const logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      deviceManagement: { db, config, logger, jwtSecret: SECRET },
      // 받은 기기 토큰이 실제 기기 경로에서 통하는지 봅니다.
      deviceEvents: {
        db,
        outbox: createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger }),
        config,
        resolveFallConfig: () => null,
        verifyDeviceToken: createDeviceTokenVerifier(SECRET),
        sendOpsAlert: async () => ({ status: "SENT", attempts: 1 }),
        logger,
      },
    });
    const [adminUser] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: "가상관리자",
        phoneEnc: "test-only",
        role: "ADMIN",
        status: "ACTIVE",
        agencyId: null,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    adminToken = issueAccessToken({ userId: adminUser!.id, role: "ADMIN" }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(() => {
    logLines.length = 0;
  });

  // ── 도우미 ─────────────────────────────────────────────────────────────
  async function makeRecipient(name: string, addressRegion: string) {
    const [row] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-${randomBytes(4).toString("hex").toUpperCase()}`,
        name,
        birthDate: "1940-01-01",
        gender: "F",
        addressRegion,
        addressDetailEnc: "test-only",
        agencyId,
        careGroup: "GENERAL",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: "test-only",
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: false,
        status: "ACTIVE",
      })
      .returning();
    return row!;
  }

  async function inject(method: "GET" | "POST", url: string, token: string | null, payload?: unknown) {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      payload: payload as object | undefined,
    });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body, raw: res.body, headers: res.headers };
  }

  async function issue(recipientId: string) {
    const res = await inject("POST", `/recipients/${recipientId}/device-registration-codes`, adminToken, { location: "LIVING_ROOM", label: "거실" });
    expect(res.status, res.raw).toBe(201);
    return DeviceRegistrationCodeCreateResponse.parse(res.body.data);
  }

  const register = (code: string, fcmToken: string | null = `fcm-${randomUUID()}`) =>
    inject("POST", "/devices", null, { code, fcmToken, appVersion: "0.1.0" });

  const heartbeat = () => {
    const at = new Date().toISOString();
    return {
      eventId: randomUUID(),
      type: "HEARTBEAT",
      occurredAt: at,
      sentAt: at,
      configVersion: "v-current",
      payload: {
        batteryPct: 80,
        isCharging: true,
        temperatureC: 31.5,
        appVersion: "0.1.0",
        actualFps: 14.8,
        isCameraOk: true,
        isWsConnected: true,
        lastMotionAt: null,
        isTooDark: false,
        deviceTime: at,
        pendingEventCount: 0,
      },
    };
  };
  const sendHeartbeat = (deviceId: string, token: string | null) =>
    app.inject({
      method: "POST",
      url: `/api/v1/devices/${deviceId}/events`,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      payload: heartbeat(),
    });

  // ── 시험 ──────────────────────────────────────────────────────────────
  it("코드를 바꾸면 201과 기기 ID·토큰·대상자 이름·동까지 주소를 한 번 주고, devices 행과 감사 로그가 생긴다", async () => {
    const recipient = await makeRecipient("가상등록대상", "가상시 가상동");
    const issued = await issue(recipient.id);
    const fcmToken = `fcm-${randomUUID()}`;

    const res = await register(issued.code, fcmToken);
    expect(res.status, res.raw).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const data = DeviceRegistrationResponse.parse(res.body.data);
    expect(data).toMatchObject({ location: "LIVING_ROOM", label: "거실", recipient: { name: "가상등록대상", addressRegion: "가상시 가상동" } });

    const [row] = await db.select().from(devices).where(eq(devices.id, data.deviceId));
    expect(row).toMatchObject({ recipientId: recipient.id, status: "ACTIVE", appVersion: "0.1.0", fcmToken, revokedAt: null });
    // 토큰 자체는 저장하지 않습니다.
    expect(JSON.stringify(row)).not.toContain(data.deviceToken);

    const [code] = await db.select().from(deviceRegistrationCodes).where(eq(deviceRegistrationCodes.id, issued.codeId));
    expect(code!.usedAt).not.toBeNull();
    expect(code!.deviceId).toBe(data.deviceId);

    const audits = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "DEVICE_REGISTERED"), eq(auditLogs.targetId, data.deviceId)));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorType: "DEVICE", actorId: data.deviceId, targetType: "DEVICE", result: "SUCCESS" });

    // 받은 토큰이 기기 경로에서 통합니다.
    expect((await sendHeartbeat(data.deviceId, data.deviceToken)).statusCode).toBe(200);

    // 관리자 상태 조회에서 사용됨과 등록된 기기가 보입니다.
    const status = await inject("GET", `/device-registration-codes/${issued.codeId}`, adminToken);
    expect(status.body.data).toMatchObject({ status: "USED", device: { id: data.deviceId } });
  });

  it("로그·감사 로그에 코드, 기기 토큰, FCM 토큰, 대상자 이름·주소가 남지 않는다", async () => {
    const recipient = await makeRecipient("가상로그대상", "가상시 로그동");
    const issued = await issue(recipient.id);
    const fcmToken = `fcm-${randomUUID()}`;
    logLines.length = 0;
    const res = await register(issued.code, fcmToken);
    expect(res.status, res.raw).toBe(201);
    const data = DeviceRegistrationResponse.parse(res.body.data);

    const [audit] = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "DEVICE_REGISTERED"), eq(auditLogs.targetId, data.deviceId)));
    const secrets = [issued.code, data.deviceToken, fcmToken, "가상로그대상", "가상시 로그동"];
    const logged = logLines.join("\n");
    expect(logged).toContain(data.deviceId);
    for (const secret of secrets) {
      expect(logged).not.toContain(secret);
      expect(JSON.stringify(audit)).not.toContain(secret);
    }
  });

  it("fcmToken이 null이어도 등록되고, 키를 빼거나 앱 버전 형식이 틀리면 400이다", async () => {
    const recipient = await makeRecipient("가상널대상", "가상시 널동");
    const ok = await register((await issue(recipient.id)).code, null);
    expect(ok.status, ok.raw).toBe(201);
    const [row] = await db.select().from(devices).where(eq(devices.id, ok.body.data.deviceId));
    expect(row!.fcmToken).toBeNull();

    const { code } = await issue(recipient.id);
    expect((await inject("POST", "/devices", null, { code, appVersion: "0.1.0" })).status).toBe(400);
    expect((await inject("POST", "/devices", null, { code, fcmToken: null, appVersion: "v1" })).status).toBe(400);
    expect((await inject("POST", "/devices", null, { code, fcmToken: null, appVersion: "0.1.0", extra: 1 })).status).toBe(400);
    // 400이 난 요청은 코드를 쓰지 않았습니다.
    expect((await register(code)).status).toBe(201);
  });

  it("쓴 코드로 다시 등록하면 409 `REGISTRATION_CODE_USED`이고 기기는 더 생기지 않는다", async () => {
    const recipient = await makeRecipient("가상재사용", "가상시 재사용동");
    const { code } = await issue(recipient.id);
    expect((await register(code)).status).toBe(201);
    const again = await register(code);
    expect(again.status).toBe(409);
    expect(again.body.error?.code).toBe("REGISTRATION_CODE_USED");
    expect(again.raw).not.toContain(code);
    const rows = await db.select().from(devices).where(eq(devices.recipientId, recipient.id));
    expect(rows).toHaveLength(1);
  });

  it("만료된 코드와 없는(틀린) 코드는 같은 409 `REGISTRATION_CODE_EXPIRED`이다", async () => {
    const recipient = await makeRecipient("가상만료", "가상시 만료동");
    const issued = await issue(recipient.id);
    await db.update(deviceRegistrationCodes).set({ expiresAt: sql`now() - interval '1 second'` }).where(eq(deviceRegistrationCodes.id, issued.codeId));
    const expired = await register(issued.code);
    expect(expired.status).toBe(409);
    expect(expired.body.error?.code).toBe("REGISTRATION_CODE_EXPIRED");

    const unknown = await register(randomBytes(32).toString("base64url"));
    expect(unknown.status).toBe(409);
    expect(unknown.body.error?.code).toBe("REGISTRATION_CODE_EXPIRED");
    expect(await db.select().from(devices).where(eq(devices.recipientId, recipient.id))).toHaveLength(0);
  });

  it("같은 코드로 동시에 두 번 바꿔도 한 번만 성공하고 기기는 1대, 감사 로그는 1줄이다", async () => {
    const recipient = await makeRecipient("가상동시", "가상시 동시동");
    const { code } = await issue(recipient.id);
    const results = await Promise.all([register(code), register(code)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const rows = await db.select().from(devices).where(eq(devices.recipientId, recipient.id));
    expect(rows).toHaveLength(1);
    expect(await db.select().from(auditLogs).where(and(eq(auditLogs.action, "DEVICE_REGISTERED"), eq(auditLogs.targetId, rows[0]!.id)))).toHaveLength(1);
  });

  it("토큰이 없는 기기 요청은 401이다(기존 기기 경로 `POST /devices/{deviceId}/events`로 확인)", async () => {
    const recipient = await makeRecipient("가상무토큰", "가상시 무토큰동");
    const res = await register((await issue(recipient.id)).code);
    const data = DeviceRegistrationResponse.parse(res.body.data);
    expect((await sendHeartbeat(data.deviceId, null)).statusCode).toBe(401);
    expect((await sendHeartbeat(data.deviceId, "not-a-token")).statusCode).toBe(401);
  });

  it("폐기한 기기를 새 QR로 다시 등록하면 새 기기 ID와 토큰으로 동작하고, 옛 토큰은 401이다", async () => {
    const recipient = await makeRecipient("가상재등록", "가상시 재등록동");
    const old = DeviceRegistrationResponse.parse((await register((await issue(recipient.id)).code)).body.data);
    expect((await inject("POST", `/devices/${old.deviceId}/revocation`, adminToken)).status).toBe(200);

    const renewed = DeviceRegistrationResponse.parse((await register((await issue(recipient.id)).code)).body.data);
    expect(renewed.deviceId).not.toBe(old.deviceId);
    expect(renewed.deviceToken).not.toBe(old.deviceToken);
    expect((await sendHeartbeat(renewed.deviceId, renewed.deviceToken)).statusCode).toBe(200);
    const rejected = await sendHeartbeat(old.deviceId, old.deviceToken);
    expect(rejected.statusCode).toBe(401);
  });
});
