import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger, loadConfig, type OpsAlertInput } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { evaluateDeviceStatus } from "@ai-care/shared/devices";
import { createOutbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";
import { createDeviceTokenVerifier, signDeviceToken } from "./device-token.js";

// 이슈 #99 완료 조건 가운데 heartbeat 수집을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 끊김 감지·알림은 packages/shared/src/devices/offline-detector.db.test.ts에서 확인합니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const baseConfig = loadConfig();
const config = baseConfig;
const SECRET = randomBytes(24).toString("hex");
const { agencies, deviceHeartbeats, devices, recipients } = schema;

type Db = ReturnType<typeof drizzle<typeof schema>>;

describe.skipIf(!TEST_DB_URL)("heartbeat 수집 (#99)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  const opsAlerts: OpsAlertInput[] = [];
  const logLines: string[] = [];

  async function build(withConfig: typeof baseConfig): Promise<FastifyInstance> {
    const logger = createLogger({ service: "test", level: "debug", write: (line) => logLines.push(line) });
    const outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: withConfig.outbox, logger });
    return buildApp({
      logger,
      checkDatabase: async () => undefined,
      deviceEvents: {
        db,
        outbox,
        config: withConfig,
        resolveFallConfig: () => null,
        verifyDeviceToken: createDeviceTokenVerifier(SECRET),
        sendOpsAlert: async (input) => {
          opsAlerts.push(input);
          return { status: "SENT", attempts: 1 };
        },
        logger,
      },
    });
  }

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
    app = await build(config);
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
    opsAlerts.length = 0;
    logLines.length = 0;
  });

  async function world(options: { recipientStatus?: "PREPARING" | "ACTIVE" | "INACTIVE" } = {}) {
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
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: options.recipientStatus ?? "ACTIVE",
      })
      .returning();
    const tokenId = randomUUID();
    const [row] = await db
      .insert(devices)
      .values({ recipientId: recipient!.id, location: "BEDROOM", label: "안방", status: "ACTIVE", tokenId, appVersion: "0.9.0" })
      .returning();
    return { recipientId: recipient!.id, deviceId: row!.id, tokenId, token: signDeviceToken({ deviceId: row!.id, tokenId }, SECRET) };
  }
  type World = Awaited<ReturnType<typeof world>>;

  function heartbeat(payload: Record<string, unknown> = {}, options: { skewSec?: number } = {}) {
    const sentAt = new Date(Date.now() + (options.skewSec ?? 0) * 1000);
    return {
      eventId: randomUUID(),
      type: "HEARTBEAT",
      occurredAt: sentAt.toISOString(),
      sentAt: sentAt.toISOString(),
      configVersion: "v-current",
      payload: {
        batteryPct: 80,
        isCharging: true,
        temperatureC: 31.5,
        appVersion: "1.0.0",
        actualFps: 14.8,
        isCameraOk: true,
        isWsConnected: true,
        lastMotionAt: null,
        isTooDark: false,
        deviceTime: sentAt.toISOString(),
        pendingEventCount: 0,
        ...payload,
      },
    };
  }

  const post = (w: Pick<World, "deviceId" | "token">, body: object, instance: FastifyInstance = app) =>
    instance.inject({ method: "POST", url: `/api/v1/devices/${w.deviceId}/events`, headers: { authorization: `Bearer ${w.token}` }, payload: body });
  const row = async (id: string) => (await db.select().from(devices).where(eq(devices.id, id)))[0]!;
  const history = (id: string) => db.select().from(deviceHeartbeats).where(eq(deviceHeartbeats.deviceId, id));
  const statusOf = async (id: string, withConfig = config) => {
    const r = await row(id);
    return evaluateDeviceStatus(r, withConfig.device, new Date());
  };

  describe("받기", () => {
    it("heartbeat를 보내면 마지막 수신 시각이 바뀌고, 응답에 서버 시각이 있다", async () => {
      const w = await world();
      expect((await row(w.deviceId)).lastHeartbeatAt).toBeNull();

      const before = Date.now();
      const res = await post(w, heartbeat());

      expect(res.statusCode).toBe(200);
      expect(res.json().data).toBeNull();
      const serverTime = new Date(res.json().meta.serverTime).getTime();
      expect(Math.abs(serverTime - Date.now())).toBeLessThan(5000);
      expect(res.json().meta.traceId).toBeTruthy();
      const saved = await row(w.deviceId);
      expect(saved.lastHeartbeatAt).not.toBeNull();
      // 수신 시각은 서버(DB) 시각이다
      expect(Math.abs(saved.lastHeartbeatAt!.getTime() - before)).toBeLessThan(5000);
    });

    it("배터리·충전·온도·fps·앱 버전·못 보낸 기록 수·어두움을 기기에 저장하고 이력을 남긴다", async () => {
      const w = await world();
      await post(w, heartbeat({ batteryPct: 63, isCharging: false, temperatureC: 38.2, actualFps: 12.1, appVersion: "1.2.0", pendingEventCount: 3, isTooDark: true }));
      const saved = await row(w.deviceId);
      expect(saved).toMatchObject({
        lastBatteryPct: 63,
        lastIsCharging: false,
        lastTemperatureC: 38.2,
        lastActualFps: 12.1,
        appVersion: "1.2.0",
        pendingEventCount: 3,
        isTooDark: true,
      });
      const [log] = await history(w.deviceId);
      expect(log).toMatchObject({ batteryPct: 63, isCharging: false, temperatureC: 38.2, actualFps: 12.1, isCameraOk: true, isWsConnected: true, isTooDark: true });
      expect(log!.receivedAt.getTime()).toBe(saved.lastHeartbeatAt!.getTime());
    });

    it("온도를 못 준 기기도 받는다 (null)", async () => {
      const w = await world();
      expect((await post(w, heartbeat({ temperatureC: null }))).statusCode).toBe(200);
      expect((await row(w.deviceId)).lastTemperatureC).toBeNull();
    });

    it("형식이 틀리면 400이고 기기 상태는 바뀌지 않는다", async () => {
      const w = await world();
      const bad = heartbeat();
      (bad.payload as Record<string, unknown>).batteryPct = 140;
      const res = await post(w, bad);
      expect(res.statusCode).toBe(400);
      expect((await row(w.deviceId)).lastHeartbeatAt).toBeNull();
      expect(await history(w.deviceId)).toHaveLength(0);
    });

    it("같은 heartbeat를 다시 보내도 오류 없이 받는다", async () => {
      const w = await world();
      const body = heartbeat();
      expect((await post(w, body)).statusCode).toBe(200);
      expect((await post(w, body)).statusCode).toBe(200);
    });

    it("대상자가 아직 활성이 아니어도 heartbeat는 받는다 (활성이 되려면 감지 폰이 온라인이어야 하므로)", async () => {
      const w = await world({ recipientStatus: "PREPARING" });
      expect((await post(w, heartbeat())).statusCode).toBe(200);
      expect((await row(w.deviceId)).lastHeartbeatAt).not.toBeNull();
    });
  });

  describe("폐기한 토큰", () => {
    it("폐기한 토큰으로 heartbeat를 보내면 401 DEVICE_TOKEN_REVOKED가 오고 기록하지 않는다", async () => {
      const w = await world();
      await db.update(devices).set({ status: "REVOKED", revokedAt: new Date() }).where(eq(devices.id, w.deviceId));
      const res = await post(w, heartbeat());
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe("DEVICE_TOKEN_REVOKED");
      expect((await row(w.deviceId)).lastHeartbeatAt).toBeNull();
    });
  });

  describe("FCM 토큰", () => {
    it("실려 오면 기기의 FCM 토큰을 바꾸고, 없으면 그대로 두며, 로그에 남기지 않는다", async () => {
      const w = await world();
      const secret = `fcm-${randomBytes(12).toString("hex")}`;
      await post(w, heartbeat({ fcmToken: secret }));
      expect((await row(w.deviceId)).fcmToken).toBe(secret);

      await post(w, heartbeat());
      expect((await row(w.deviceId)).fcmToken).toBe(secret);

      const next = `fcm-${randomBytes(12).toString("hex")}`;
      await post(w, heartbeat({ fcmToken: next }));
      expect((await row(w.deviceId)).fcmToken).toBe(next);
      expect(logLines.join("\n")).not.toContain(secret);
      expect(logLines.join("\n")).not.toContain(next);
    });
  });

  describe("최근 활동 시각", () => {
    it("마지막 움직임 시각을 저장하고, 더 오래된 값으로 되돌리지 않는다", async () => {
      const w = await world();
      const recent = new Date(Date.now() - 60_000);
      const older = new Date(Date.now() - 10 * 60_000);
      await post(w, heartbeat({ lastMotionAt: recent.toISOString() }));
      expect(Math.abs((await row(w.deviceId)).lastMotionAt!.getTime() - recent.getTime())).toBeLessThan(1000);
      await post(w, heartbeat({ lastMotionAt: older.toISOString() }));
      expect(Math.abs((await row(w.deviceId)).lastMotionAt!.getTime() - recent.getTime())).toBeLessThan(1000);
      await post(w, heartbeat({ lastMotionAt: null }));
      expect((await row(w.deviceId)).lastMotionAt).not.toBeNull();
    });

    it("기기 시계가 틀려도 서버 시각 기준으로 고쳐 저장한다", async () => {
      const w = await world();
      // 기기 시계가 5분 빠르다: 기기 시각으로 "지금"이면 서버 시각으로는 5분 전
      const skewSec = 300;
      const deviceNow = new Date(Date.now() + skewSec * 1000);
      await post(w, heartbeat({ deviceTime: deviceNow.toISOString(), lastMotionAt: new Date(deviceNow.getTime() - 120_000).toISOString() }));
      const saved = await row(w.deviceId);
      expect(Math.abs(saved.clockSkewSec! - skewSec)).toBeLessThanOrEqual(2);
      // 서버 시각으로 2분 전
      expect(Math.abs(saved.lastMotionAt!.getTime() - (Date.now() - 120_000))).toBeLessThan(3000);
    });

    it("미래 시각은 지금으로 막는다", async () => {
      const w = await world();
      await post(w, heartbeat({ lastMotionAt: new Date(Date.now() + 3_600_000).toISOString() }));
      expect((await row(w.deviceId)).lastMotionAt!.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    });
  });

  describe("기기 상태 응답의 경고", () => {
    it("배터리 기준 미만이면서 충전 중이 아닌 heartbeat를 보내면 배터리 경고가 있다", async () => {
      const w = await world();
      await post(w, heartbeat({ batteryPct: config.device.low_battery_pct - 5, isCharging: false }));
      const view = await statusOf(w.deviceId);
      expect(view.warnings).toContain("LOW_BATTERY");
      expect(view).toMatchObject({ connection: "ONLINE", lastBatteryPct: config.device.low_battery_pct - 5, lastIsCharging: false });
    });

    it("충전 중이면 배터리가 낮아도 경고가 없다", async () => {
      const w = await world();
      await post(w, heartbeat({ batteryPct: 5, isCharging: true }));
      expect((await statusOf(w.deviceId)).warnings).not.toContain("LOW_BATTERY");
    });

    it("온도 경고와 시계 틀림 경고가 붙는다", async () => {
      const w = await world();
      await post(w, heartbeat({ temperatureC: config.device.high_temp_c + 1, deviceTime: new Date(Date.now() + (config.device.clock_skew_max_sec + 20) * 1000).toISOString() }));
      expect((await statusOf(w.deviceId)).warnings).toEqual(expect.arrayContaining(["HIGH_TEMPERATURE", "CLOCK_SKEW"]));
    });

    it("어두움은 기준 시간을 넘어 이어질 때만 경고이고, 풀리면 지워진다", async () => {
      const w = await world();
      await post(w, heartbeat({ isTooDark: true }));
      expect((await statusOf(w.deviceId)).warnings).not.toContain("TOO_DARK");
      // 어두움이 시작된 지 기준 시간이 지난 것으로 만든다
      await pool.query("UPDATE devices SET warnings = jsonb_build_object('TOO_DARK', (now() - ($2::int * interval '1 minute') - interval '1 second')::text) WHERE id = $1", [w.deviceId, config.device.dark_warn_min]);
      await post(w, heartbeat({ isTooDark: true }));
      expect((await statusOf(w.deviceId)).warnings).toContain("TOO_DARK");
      await post(w, heartbeat({ isTooDark: false }));
      const view = await statusOf(w.deviceId);
      expect(view.warnings).not.toContain("TOO_DARK");
      expect((await row(w.deviceId)).isTooDark).toBe(false);
    });

    it("낙상 기록 거부 표시가 이미 있어도 heartbeat가 지우지 않는다", async () => {
      const w = await world();
      await pool.query("UPDATE devices SET warnings = jsonb_build_object('FALL_EVENT_REJECTED', now()::text) WHERE id = $1", [w.deviceId]);
      await post(w, heartbeat());
      expect((await statusOf(w.deviceId)).warnings).toContain("FALL_EVENT_REJECTED");
    });
  });

  describe("끊김에서 돌아오기", () => {
    async function makeOffline(id: string) {
      await pool.query(
        "UPDATE devices SET last_heartbeat_at = now() - interval '10 minutes', offline_since = now() - interval '10 minutes', offline_notice_stage = 'OFFLINE', offline_notified_at = now() - interval '9 minutes' WHERE id = $1",
        [id],
      );
    }

    it("heartbeat가 다시 오면 온라인으로 돌아오고 끊김 표시가 지워진다", async () => {
      const w = await world();
      await post(w, heartbeat());
      await makeOffline(w.deviceId);
      expect((await statusOf(w.deviceId)).connection).toBe("OFFLINE");

      await post(w, heartbeat());

      const saved = await row(w.deviceId);
      expect(saved).toMatchObject({ offlineSince: null, offlineNoticeStage: null, offlineNotifiedAt: null });
      expect((await statusOf(w.deviceId)).connection).toBe("ONLINE");
    });

    it("카메라 실패가 실린 heartbeat는 와도 끊김이 풀리지 않고, 정상 heartbeat가 오면 풀린다", async () => {
      const w = await world();
      await post(w, heartbeat());
      await makeOffline(w.deviceId);

      await post(w, heartbeat({ isCameraOk: false }));
      expect((await row(w.deviceId)).offlineSince).not.toBeNull();
      expect(await statusOf(w.deviceId)).toMatchObject({ connection: "OFFLINE", offlineReason: "CAMERA_FAILED" });

      await post(w, heartbeat({ isCameraOk: true }));
      expect((await row(w.deviceId)).offlineSince).toBeNull();
      expect((await statusOf(w.deviceId)).connection).toBe("ONLINE");
    });
  });

  describe("인증 실패", () => {
    it("서명이 틀린 토큰으로 보내면 401이고 이 기기에 인증 실패가 적힌다. 정상 heartbeat가 오면 지워진다", async () => {
      const w = await world();
      const bad = await post({ deviceId: w.deviceId, token: "not-a-valid-token" }, heartbeat());
      expect(bad.statusCode).toBe(401);
      expect(bad.json().error.code).toBe("AUTH_TOKEN_INVALID");
      expect((await row(w.deviceId)).authFailedAt).not.toBeNull();

      await post(w, heartbeat());
      expect((await row(w.deviceId)).authFailedAt).toBeNull();
    });

    it("heartbeat가 끊긴 채 인증 실패가 이어지면 끊김 이유가 인증 실패다", async () => {
      const w = await world();
      await post(w, heartbeat());
      await pool.query("UPDATE devices SET last_heartbeat_at = now() - interval '10 minutes' WHERE id = $1", [w.deviceId]);
      await post({ deviceId: w.deviceId, token: "not-a-valid-token" }, heartbeat());
      expect(await statusOf(w.deviceId)).toMatchObject({ connection: "OFFLINE", offlineReason: "AUTH_FAILED" });
    });

    it("기기 번호 형식이 아닌 경로로 불러도 오류 없이 401이다", async () => {
      const res = await app.inject({ method: "POST", url: "/api/v1/devices/not-a-uuid/events", headers: { authorization: "Bearer bad" }, payload: heartbeat() });
      expect(res.statusCode).toBe(401);
    });

    it("폐기한 토큰의 거부는 인증 실패로 적지 않는다 (폐기와 구분)", async () => {
      const w = await world();
      await db.update(devices).set({ status: "REVOKED", revokedAt: new Date() }).where(eq(devices.id, w.deviceId));
      await post(w, heartbeat());
      expect((await row(w.deviceId)).authFailedAt).toBeNull();
    });
  });

  describe("최소 지원 앱 버전", () => {
    it("미달로 바뀔 때 운영 알림을 한 번만 보내고, 올라갔다가 다시 미달이 되면 한 번 더 보낸다", async () => {
      const withMin = { ...baseConfig, device: { ...baseConfig.device, min_supported_app_version: "1.5.0" } };
      const strict = await build(withMin);
      try {
        const w = await world();
        await post(w, heartbeat({ appVersion: "1.0.0" }), strict);
        await post(w, heartbeat({ appVersion: "1.0.0" }), strict);
        await post(w, heartbeat({ appVersion: "1.0.0" }), strict);
        expect(opsAlerts).toHaveLength(1);
        expect(opsAlerts[0]).toMatchObject({ kind: "DEVICE_APP_VERSION_BELOW_MIN", subjectId: w.deviceId });
        expect((await evaluateDeviceStatus(await row(w.deviceId), withMin.device, new Date())).warnings).toContain("APP_VERSION_BELOW_MIN");

        await post(w, heartbeat({ appVersion: "1.5.0" }), strict);
        expect(opsAlerts).toHaveLength(1);
        expect((await evaluateDeviceStatus(await row(w.deviceId), withMin.device, new Date())).warnings).not.toContain("APP_VERSION_BELOW_MIN");

        await post(w, heartbeat({ appVersion: "1.4.0" }), strict);
        expect(opsAlerts).toHaveLength(2);
        expect(opsAlerts[1]!.discriminator).not.toBe(opsAlerts[0]!.discriminator);
      } finally {
        await strict.close();
      }
    });

    it("최소 버전 설정이 비어 있으면 알리지 않는다", async () => {
      const w = await world();
      await post(w, heartbeat({ appVersion: "0.0.1" }));
      expect(opsAlerts).toEqual([]);
    });
  });
});
