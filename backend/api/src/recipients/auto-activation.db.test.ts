import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox, createOutboxContext } from "@ai-care/shared/queue";
import { tryActivateRecipient } from "@ai-care/shared/recipients";
import { buildApp } from "../app.js";
import { createDeviceTokenVerifier, signDeviceToken } from "../devices/device-token.js";

// 이슈 #956 완료 조건: 대상자 운영 중 자동 전환(F-RCP-02 7번, 부록 B 356번)을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다.
// 다섯 지점마다 "마지막 조건이 채워지는 순간 ACTIVE"와 "조건이 하나라도 모자라면 PREPARING"을 확인하고, 동시 호출·방향·푸시 대상·준비 중 목록을 봅니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const { agencies, auditLogs, devices, notifications, pushTokens, recipientAssignments, recipients, refreshTokens, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];

/** 일부러 비워 두는 조건 */
type Withhold = "ASSIGNMENT" | "COLLECTION_CONSENT" | "HEALTH_CONSENT" | "ONLINE_DEVICE" | "PUSH_TOKEN" | "PUSH_ENABLED";

describe.skipIf(!TEST_DB_URL)("대상자 운영 중 자동 전환 (#956)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  let admin: { id: string };
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });

  beforeAll(async () => {
    dbName = `ai_care_test_${randomBytes(6).toString("hex")}`;
    const client = new pg.Client({ connectionString: TEST_DB_URL });
    await client.connect();
    await client.query(`CREATE DATABASE ${dbName}`);
    await client.end();
    const url = new URL(TEST_DB_URL as string);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    pool.on("error", () => {});
    await migrateUp(pool);
    db = drizzle(pool, { schema });
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    agencyId = agency!.id;
    const logger = createLogger({ service: "test", level: "debug", write: () => undefined });
    const outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger });
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      recipients: { db, config, jwtSecret: SECRET, cipher, outbox },
      pushTokens: { db, jwtSecret: SECRET, activation: { outbox, offlineThresholdSec: config.device.offline_threshold_sec } },
      deviceEvents: {
        db,
        outbox,
        config,
        resolveFallConfig: () => null,
        verifyDeviceToken: createDeviceTokenVerifier(SECRET),
        sendOpsAlert: async () => ({ status: "SENT", attempts: 1 }),
        logger,
      },
    });
    admin = await makeUser("ADMIN", { agencyId: null });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    const client = new pg.Client({ connectionString: TEST_DB_URL });
    await client.connect();
    await client.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await client.end();
  });

  // ── 도우미 ─────────────────────────────────────────────────────────────
  const tokenOf = (userId: string, role: Role) => issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role, overrides: Partial<typeof users.$inferInsert> = {}) {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: `가상${role}${randomBytes(2).toString("hex")}`,
        phoneEnc: await cipher.encrypt("phone", "010-0000-0000"),
        role,
        status: "ACTIVE",
        agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
        ...overrides,
      })
      .returning();
    return row!;
  }

  /** 로그인은 살아 있고 푸시 토큰은 `withhold`에 따라 없거나 꺼져 있는 담당자 */
  async function careWorker(withhold: ReadonlySet<Withhold>) {
    const user = await makeUser("CARE_WORKER");
    await db.insert(refreshTokens).values({ userId: user.id, tokenHash: randomBytes(16).toString("hex"), expiresAt: sql`now() + interval '1 day'` });
    if (!withhold.has("PUSH_TOKEN")) {
      const on = !withhold.has("PUSH_ENABLED");
      await db.insert(pushTokens).values({ userId: user.id, fcmToken: randomBytes(16).toString("hex"), platform: "ANDROID", isNotificationEnabled: on, isEmergencyChannelEnabled: on });
    }
    return user;
  }

  /**
   * 준비 중 대상자. 다섯 조건 가운데 `withhold`에 든 것만 비워 둡니다. `PUSH_TOKEN`·`PUSH_ENABLED`는 1차 담당자의 푸시 토큰을 없애거나 끕니다.
   * 배정을 비우면(`ASSIGNMENT`) 담당자들은 만들어 두기만 하고 배정하지 않습니다(`assignNow`로 배정).
   */
  async function world(withhold: Withhold[] = []) {
    const skip = new Set(withhold);
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: `R-${randomUUID().slice(0, 8)}`,
        name: "가상대상자",
        birthDate: "1945-03-02",
        gender: "여",
        addressRegion: "가상시 가상구 가상동",
        addressDetailEnc: await cipher.encrypt("address", "가상 주소"),
        agencyId,
        careGroup: "INTENSIVE",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: await cipher.encrypt("contact", "[]"),
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: false,
        status: "PREPARING",
        collectionConsentedAt: skip.has("COLLECTION_CONSENT") ? null : new Date(),
        healthConsentedAt: skip.has("HEALTH_CONSENT") ? null : new Date(),
      })
      .returning();
    const id = recipient!.id;
    const primary = await careWorker(skip);
    const secondary = await careWorker(new Set());
    const social = await makeUser("SOCIAL_WORKER");
    const assignRows = [
      { recipientId: id, userId: primary.id, alertPriority: 1 },
      { recipientId: id, userId: secondary.id, alertPriority: 2 },
      { recipientId: id, userId: social.id, alertPriority: null },
    ];
    if (!skip.has("ASSIGNMENT")) {
      await db.insert(recipientAssignments).values(assignRows);
    }
    const [device] = await db
      .insert(devices)
      .values({
        recipientId: id,
        location: "BEDROOM",
        label: "안방",
        status: "ACTIVE",
        tokenId: randomUUID(),
        appVersion: "1.0.0",
        lastHeartbeatAt: skip.has("ONLINE_DEVICE") ? null : sql`now() - interval '10 seconds'`,
      })
      .returning();
    return {
      id,
      primary,
      secondary,
      social,
      device: device!,
      deviceToken: signDeviceToken({ deviceId: device!.id, tokenId: device!.tokenId }, SECRET),
      assign: () => req("PUT", `/recipients/${id}/assignments`, tokenOf(admin.id, "ADMIN"), { assignments: assignRows.map(({ userId, alertPriority }) => ({ userId, alertPriority })) }),
    };
  }
  type World = Awaited<ReturnType<typeof world>>;

  async function req(method: "GET" | "POST" | "PATCH" | "PUT", url: string, token: string, payload?: unknown) {
    const res = await app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload: payload as object | undefined });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as { data?: any; meta?: any }, raw: res.body }; // eslint-disable-line @typescript-eslint/no-explicit-any
  }

  const heartbeat = (w: World) => {
    const sentAt = new Date();
    return app.inject({
      method: "POST",
      url: `/api/v1/devices/${w.device.id}/events`,
      headers: { authorization: `Bearer ${w.deviceToken}` },
      payload: {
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
        },
      },
    });
  };

  const statusOf = async (id: string) => (await db.select({ status: recipients.status }).from(recipients).where(eq(recipients.id, id)))[0]!.status;
  /** 자동 전환의 감사 로그(주체 `SYSTEM`). 사람이 고친 요청의 감사 로그는 따로 남습니다. */
  const activationAudits = (id: string) => db.select().from(auditLogs).where(and(eq(auditLogs.action, "RECIPIENT_UPDATED"), eq(auditLogs.actorType, "SYSTEM"), eq(auditLogs.targetId, id)));
  const pushesOf = (id: string) => db.select().from(notifications).where(and(eq(notifications.type, "RECIPIENT_ACTIVATED"), eq(notifications.recipientId, id)));

  /** 전환된 대상자의 감사 로그(주체 `SYSTEM`)와 1·2차에게만 간 푸시를 확인합니다. */
  async function expectActivated(w: World, trigger: string) {
    expect(await statusOf(w.id)).toBe("ACTIVE");
    const audits = await activationAudits(w.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorType: "SYSTEM", actorId: null, detail: expect.objectContaining({ statusFrom: "PREPARING", statusTo: "ACTIVE", trigger }) });
    const pushes = await pushesOf(w.id);
    expect(pushes.map((n) => n.userId).sort()).toEqual([w.primary.id, w.secondary.id].sort());
    expect(pushes.map((n) => n.userId)).not.toContain(w.social.id);
  }
  async function expectStillPreparing(w: World) {
    expect(await statusOf(w.id)).toBe("PREPARING");
    expect(await activationAudits(w.id)).toHaveLength(0);
    expect(await pushesOf(w.id)).toHaveLength(0);
  }

  // ── 다섯 지점 ──────────────────────────────────────────────────────────
  describe("배정 저장 (ASSIGNMENT_SAVED)", () => {
    it("마지막 조건인 배정을 저장하면 운영 중이 된다", async () => {
      const w = await world(["ASSIGNMENT"]);
      expect(await statusOf(w.id)).toBe("PREPARING");
      const res = await w.assign();
      expect(res.status, res.raw).toBe(200);
      await expectActivated(w, "ASSIGNMENT_SAVED");
    });
    it("다른 조건이 모자라면 준비 중에 남는다", async () => {
      const w = await world(["ASSIGNMENT", "HEALTH_CONSENT"]);
      expect((await w.assign()).status).toBe(200);
      await expectStillPreparing(w);
    });
  });

  describe("동의일 저장 (CONSENT_SAVED)", () => {
    it("마지막 조건인 동의일을 저장하면 운영 중이 된다", async () => {
      const w = await world(["COLLECTION_CONSENT"]);
      const res = await req("PATCH", `/recipients/${w.id}`, tokenOf(admin.id, "ADMIN"), { collectionConsentedAt: "2026-12-01T09:00:00+09:00" });
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data.status).toBe("ACTIVE");
      await expectActivated(w, "CONSENT_SAVED");
    });
    it("다른 조건이 모자라면 준비 중에 남는다", async () => {
      const w = await world(["COLLECTION_CONSENT", "ONLINE_DEVICE"]);
      const res = await req("PATCH", `/recipients/${w.id}`, tokenOf(admin.id, "ADMIN"), { collectionConsentedAt: "2026-12-01T09:00:00+09:00" });
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data.status).toBe("PREPARING");
      await expectStillPreparing(w);
    });
  });

  describe("감지 폰 heartbeat (DEVICE_ONLINE)", () => {
    it("끊김에서 켜지는 첫 heartbeat가 마지막 조건이면 운영 중이 된다", async () => {
      const w = await world(["ONLINE_DEVICE"]);
      expect((await heartbeat(w)).statusCode).toBe(200);
      await expectActivated(w, "DEVICE_ONLINE");
    });
    it("다른 조건이 모자라면 준비 중에 남는다", async () => {
      const w = await world(["ONLINE_DEVICE", "COLLECTION_CONSENT"]);
      expect((await heartbeat(w)).statusCode).toBe(200);
      await expectStillPreparing(w);
    });
    it("이미 켜져 있던 폰의 heartbeat는 다시 검사하지 않는다(끊김→켜짐일 때만)", async () => {
      const w = await world();
      // 모든 조건이 맞는데도 준비 중인 상태를 만들어, 켜져 있던 폰의 heartbeat가 전환을 일으키지 않는지 봅니다.
      expect(await statusOf(w.id)).toBe("PREPARING");
      expect((await heartbeat(w)).statusCode).toBe(200);
      await expectStillPreparing(w);
    });
  });

  describe("1·2차 푸시 토큰 등록 (PUSH_TOKEN_REGISTERED)", () => {
    it("마지막 조건인 1차의 토큰 등록이면 운영 중이 된다", async () => {
      const w = await world(["PUSH_TOKEN"]);
      const res = await req("POST", "/push-tokens", tokenOf(w.primary.id, "CARE_WORKER"), {
        fcmToken: `fcm-${randomUUID()}`,
        platform: "ANDROID",
        isNotificationEnabled: true,
        isEmergencyChannelEnabled: true,
      });
      expect(res.status, res.raw).toBe(201);
      await expectActivated(w, "PUSH_TOKEN_REGISTERED");
    });
    it("다른 조건이 모자라면 준비 중에 남는다", async () => {
      const w = await world(["PUSH_TOKEN", "HEALTH_CONSENT"]);
      const res = await req("POST", "/push-tokens", tokenOf(w.primary.id, "CARE_WORKER"), {
        fcmToken: `fcm-${randomUUID()}`,
        platform: "ANDROID",
        isNotificationEnabled: true,
        isEmergencyChannelEnabled: true,
      });
      expect(res.status, res.raw).toBe(201);
      await expectStillPreparing(w);
    });
    it("1·2차가 아닌 담당자(사회복지사)의 토큰 등록은 검사하지 않는다", async () => {
      const w = await world(["PUSH_TOKEN"]);
      const res = await req("POST", "/push-tokens", tokenOf(w.social.id, "SOCIAL_WORKER"), {
        fcmToken: `fcm-${randomUUID()}`,
        platform: "ANDROID",
        isNotificationEnabled: true,
        isEmergencyChannelEnabled: true,
      });
      expect(res.status, res.raw).toBe(201);
      await expectStillPreparing(w);
    });
  });

  describe("알림 권한 재개 보고 (PUSH_SETTINGS_REPORTED)", () => {
    const tokenIdOf = async (userId: string) => (await db.select({ id: pushTokens.id }).from(pushTokens).where(eq(pushTokens.userId, userId)))[0]!.id;
    it("꺼 둔 알림 권한을 다시 켰다는 보고가 마지막 조건이면 운영 중이 된다", async () => {
      const w = await world(["PUSH_ENABLED"]);
      const res = await req("PATCH", `/push-tokens/${await tokenIdOf(w.primary.id)}`, tokenOf(w.primary.id, "CARE_WORKER"), { isNotificationEnabled: true, isEmergencyChannelEnabled: true });
      expect(res.status, res.raw).toBe(200);
      await expectActivated(w, "PUSH_SETTINGS_REPORTED");
    });
    it("여전히 끈 채로 보고하면 준비 중에 남는다", async () => {
      const w = await world(["PUSH_ENABLED"]);
      const res = await req("PATCH", `/push-tokens/${await tokenIdOf(w.primary.id)}`, tokenOf(w.primary.id, "CARE_WORKER"), { isNotificationEnabled: true, isEmergencyChannelEnabled: false });
      expect(res.status, res.raw).toBe(200);
      await expectStillPreparing(w);
    });
  });

  // ── 동시성·방향 ────────────────────────────────────────────────────────
  const tryOnce = (w: World) =>
    db.transaction(async (tx) => {
      const ctx = createOutboxContext(tx);
      const activated = await tryActivateRecipient(ctx, { recipientId: w.id, offlineThresholdSec: config.device.offline_threshold_sec, trigger: "ASSIGNMENT_SAVED", traceId: randomUUID() });
      return activated;
    });

  it("같은 대상자에 전환 함수를 동시에 여러 번 불러도 감사 로그와 푸시는 한 번씩만 생긴다", async () => {
    const w = await world();
    const results = await Promise.all([tryOnce(w), tryOnce(w), tryOnce(w), tryOnce(w)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await activationAudits(w.id)).toHaveLength(1);
    expect(await pushesOf(w.id)).toHaveLength(2);
    expect(await statusOf(w.id)).toBe("ACTIVE");
    // 이미 운영 중이면 다시 불러도 아무것도 하지 않습니다.
    expect(await tryOnce(w)).toBe(false);
    expect(await activationAudits(w.id)).toHaveLength(1);
  });

  it("방향은 준비 중 → 운영 중뿐이다: 감지 폰이 꺼져도 운영 중을 되돌리지 않고, 운영 종료 대상자는 자동으로 시작하지 않는다", async () => {
    const w = await world();
    expect(await tryOnce(w)).toBe(true);
    await db.update(devices).set({ lastHeartbeatAt: sql`now() - interval '1 day'` }).where(eq(devices.id, w.device.id));
    expect(await tryOnce(w)).toBe(false);
    expect(await statusOf(w.id)).toBe("ACTIVE");

    const stopped = await world();
    await db.update(recipients).set({ status: "INACTIVE" }).where(eq(recipients.id, stopped.id));
    expect(await tryOnce(stopped)).toBe(false);
    expect(await statusOf(stopped.id)).toBe("INACTIVE");
    expect(await activationAudits(stopped.id)).toHaveLength(0);
    expect(await pushesOf(stopped.id)).toHaveLength(0);
  });

  it("지워진 대상자는 건드리지 않는다", async () => {
    const w = await world();
    await db.update(recipients).set({ deletedAt: new Date() }).where(eq(recipients.id, w.id));
    expect(await tryOnce(w)).toBe(false);
    expect(await statusOf(w.id)).toBe("PREPARING");
  });

  // ── 준비 중 목록 ───────────────────────────────────────────────────────
  describe("GET /recipients?view=dashboard&status=PREPARING", () => {
    it("준비 중 대상자와 항목마다 못 채운 조건을 주고, 기본 호출(운영 중만)은 그대로다", async () => {
      const w = await world(["COLLECTION_CONSENT", "ONLINE_DEVICE"]);
      const active = await world();
      await tryOnce(active);
      const token = tokenOf(w.primary.id, "CARE_WORKER");

      const preparing = await req("GET", "/recipients?view=dashboard&status=PREPARING", token);
      expect(preparing.status, preparing.raw).toBe(200);
      const items = preparing.body.data as Array<{ id: string; activationMissing?: string[] }>;
      expect(items.map((item) => item.id)).toEqual([w.id]);
      expect(items[0]!.activationMissing).toEqual(["COLLECTION_CONSENT", "ONLINE_DEVICE"]);

      const byDefault = await req("GET", "/recipients?view=dashboard", token);
      expect(byDefault.status, byDefault.raw).toBe(200);
      expect((byDefault.body.data as Array<{ id: string }>).some((item) => item.id === w.id)).toBe(false);
      for (const item of byDefault.body.data as Array<Record<string, unknown>>) {
        expect(item).not.toHaveProperty("activationMissing");
      }
      // 운영 중이 된 대상자는 그 담당자의 기본 호출에 보입니다.
      const activeView = await req("GET", "/recipients?view=dashboard", tokenOf(active.primary.id, "CARE_WORKER"));
      expect((activeView.body.data as Array<{ id: string }>).map((item) => item.id)).toEqual([active.id]);
    });

    it("담당자 대상자 상세는 준비 중일 때만 activationMissing을 싣는다", async () => {
      const w = await world(["HEALTH_CONSENT", "PUSH_ENABLED"]);
      const token = tokenOf(w.primary.id, "CARE_WORKER");
      const preparing = await req("GET", `/recipients/${w.id}`, token);
      expect(preparing.status, preparing.raw).toBe(200);
      expect(preparing.body.data.activationMissing).toEqual(["HEALTH_CONSENT", "ALERT_UNREACHABLE"]);

      const done = await world();
      await tryOnce(done);
      const active = await req("GET", `/recipients/${done.id}`, tokenOf(done.primary.id, "CARE_WORKER"));
      expect(active.body.data).not.toHaveProperty("activationMissing");
    });
  });
});
