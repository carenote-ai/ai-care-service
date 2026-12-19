import { randomBytes, randomUUID } from "node:crypto";
import {
  RecipientDeviceListItem,
  RecipientDeviceMeResponse,
  RecipientDeviceRegistrationResponse,
  RecipientDeviceRevocationResponse,
  RecipientRegistrationCodeCreateResponse,
} from "@ai-care/contracts";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { buildApp } from "../app.js";
import { signRecipientDeviceToken } from "./recipient-device-token.js";

// 이슈 #169 대상자 폰 등록 API를 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 사람·주소·FCM 토큰은 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");

const { agencies, auditLogs, pushTokens, recipientAssignments, recipientDevices, recipientRegistrationCodes, recipients, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: unknown; traceId: string };
  meta?: { traceId: string };
}

describe.skipIf(!TEST_DB_URL)("대상자 폰 등록 (#169)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  let adminToken: string;
  let careWorkerToken: string;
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
      recipientDevices: { db, config, logger, jwtSecret: SECRET },
      pushTokens: { db, jwtSecret: SECRET },
      auth: { db, config, jwtSecret: SECRET, webOrigins: [], secureCookie: false, logger },
      incidents: { db, config, jwtSecret: SECRET, cipher: createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) }), logger },
    });
    adminToken = (await makeUser("ADMIN")).token;
    careWorkerToken = (await makeUser("CARE_WORKER")).token;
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
  async function makeUser(role: "ADMIN" | "CARE_WORKER" | "SOCIAL_WORKER" | "GUARDIAN") {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: "가상사용자",
        phoneEnc: "test-only",
        role,
        status: "ACTIVE",
        agencyId: role === "ADMIN" || role === "GUARDIAN" ? null : agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    return { id: row!.id, token: issueAccessToken({ userId: row!.id, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token };
  }

  /** 이 대상자에 배정된 생활지원사·사회복지사를 만듭니다(1·2차 없음). */
  async function assignedUser(recipientId: string, role: "CARE_WORKER" | "SOCIAL_WORKER") {
    const user = await makeUser(role);
    await db.insert(recipientAssignments).values({ recipientId, userId: user.id, alertPriority: null });
    return user;
  }

  async function makeRecipient() {
    const [row] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-${randomBytes(4).toString("hex").toUpperCase()}`,
        name: "가상대상자",
        birthDate: "1940-01-01",
        gender: "F",
        addressRegion: "가상시 가상동",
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

  async function inject(method: "GET" | "POST" | "PATCH" | "DELETE", url: string, token: string | null, payload?: unknown) {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      payload: payload as object | undefined,
    });
    return { status: res.statusCode, headers: res.headers, body: res.json() as Body };
  }

  async function issue(recipientId: string) {
    const res = await inject("POST", `/recipients/${recipientId}/recipient-registration-codes`, adminToken);
    expect([res.status, res.body.error]).toEqual([201, undefined]);
    return RecipientRegistrationCodeCreateResponse.parse(res.body.data);
  }

  const registerBody = (code: string) => ({ code, fcmToken: null, appVersion: "1.0.0" });

  async function registerPhone(recipientId: string) {
    const { code } = await issue(recipientId);
    const res = await inject("POST", "/recipient-devices", null, registerBody(code));
    expect(res.status).toBe(201);
    return RecipientDeviceRegistrationResponse.parse(res.body.data);
  }

  // ── 발급 ──────────────────────────────────────────────────────────────
  it("관리자가 코드를 발급하면 원문은 응답에만 있고 DB에는 해시만 남는다", async () => {
    const recipient = await makeRecipient();
    const res = await inject("POST", `/recipients/${recipient.id}/recipient-registration-codes`, adminToken);
    expect([res.status, res.body.error]).toEqual([201, undefined]);
    expect(res.headers["cache-control"]).toBe("no-store");
    const data = RecipientRegistrationCodeCreateResponse.parse(res.body.data);
    const [row] = await db.select().from(recipientRegistrationCodes).where(eq(recipientRegistrationCodes.id, data.codeId));
    expect(row!.codeHash).not.toContain(data.code);
    expect(JSON.stringify(row)).not.toContain(data.code);
    // 만료는 DB 시각 기준 auth.device_code_ttl_min 뒤
    const ttlMs = new Date(data.expiresAt).getTime() - new Date(data.serverTime).getTime();
    expect(ttlMs).toBe(config.auth.device_code_ttl_min * 60_000);
    expect(logLines.join("\n")).not.toContain(data.code);
  });

  it("배정되지 않은 생활지원사는 403 RECIPIENT_NOT_ASSIGNED, 사회복지사(배정돼도)·보호자는 403 AUTH_ROLE_FORBIDDEN, 없는 대상자는 404 (#958)", async () => {
    const recipient = await makeRecipient();
    const unassigned = await inject("POST", `/recipients/${recipient.id}/recipient-registration-codes`, careWorkerToken);
    expect([unassigned.status, unassigned.body.error?.code]).toEqual([403, "RECIPIENT_NOT_ASSIGNED"]);
    for (const token of [(await assignedUser(recipient.id, "SOCIAL_WORKER")).token, (await makeUser("GUARDIAN")).token]) {
      const res = await inject("POST", `/recipients/${recipient.id}/recipient-registration-codes`, token);
      expect([res.status, res.body.error?.code]).toEqual([403, "AUTH_ROLE_FORBIDDEN"]);
    }
    // 생활지원사에게는 없는 대상자도 배정 안 됨과 같게 답합니다
    const missing = await inject("POST", `/recipients/${randomUUID()}/recipient-registration-codes`, careWorkerToken);
    expect([missing.status, missing.body.error?.code]).toEqual([403, "RECIPIENT_NOT_ASSIGNED"]);
    expect((await inject("POST", `/recipients/${recipient.id}/recipient-registration-codes`, null)).status).toBe(401);
    expect((await inject("POST", `/recipients/${randomUUID()}/recipient-registration-codes`, adminToken)).status).toBe(404);
  });

  it("새 코드를 발급하면 같은 관리자의 앞 코드는 못 쓴다", async () => {
    const recipient = await makeRecipient();
    const first = await issue(recipient.id);
    await issue(recipient.id);
    const res = await inject("POST", "/recipient-devices", null, registerBody(first.code));
    expect(res.status).toBe(409);
    expect(res.body.error?.code).toBe("REGISTRATION_CODE_EXPIRED");
  });

  // ── 등록 ──────────────────────────────────────────────────────────────
  it("QR의 코드를 교환하면 토큰을 받고, 토큰으로 me를 부를 수 있다. 응답에 이름·주소가 없다", async () => {
    const recipient = await makeRecipient();
    const { code } = await issue(recipient.id);
    const res = await inject("POST", "/recipient-devices", null, registerBody(code));
    expect(res.status).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const data = RecipientDeviceRegistrationResponse.parse(res.body.data);
    expect(JSON.stringify(res.body)).not.toMatch(/가상대상자|가상시/);
    const me = await inject("GET", "/recipient-devices/me", data.recipientDeviceToken);
    expect(me.status).toBe(200);
    expect(RecipientDeviceMeResponse.parse(me.body.data).recipientDeviceId).toBe(data.recipientDeviceId);
    // 토큰에는 만료가 없어 시간이 지나도 같은 토큰이 통한다(30일 규칙 없음)
    const [phone] = await db.select().from(recipientDevices).where(eq(recipientDevices.id, data.recipientDeviceId));
    expect(phone!.lastSeenAt).not.toBeNull();
    expect(phone!.recipientId).toBe(recipient.id);
    const token = JSON.parse(Buffer.from(data.recipientDeviceToken.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    expect(token.exp).toBeUndefined();
  });

  it("등록은 감사 로그에 남고 코드·토큰은 로그에 없다", async () => {
    const recipient = await makeRecipient();
    const { code } = await issue(recipient.id);
    const res = await inject("POST", "/recipient-devices", null, registerBody(code));
    const data = RecipientDeviceRegistrationResponse.parse(res.body.data);
    const rows = await db.select().from(auditLogs).where(eq(auditLogs.targetId, recipient.id));
    const registered = rows.filter((row) => row.action === "RECIPIENT_PHONE_REGISTERED");
    expect(registered).toHaveLength(1);
    expect(JSON.stringify(registered[0])).not.toContain(code);
    expect(JSON.stringify(registered[0])).not.toContain(data.recipientDeviceToken);
    const logs = logLines.join("\n");
    expect(logs).not.toContain(code);
    expect(logs).not.toContain(data.recipientDeviceToken);
  });

  it("쓴 코드로 다시 등록하면 409 REGISTRATION_CODE_USED", async () => {
    const recipient = await makeRecipient();
    const { code } = await issue(recipient.id);
    expect((await inject("POST", "/recipient-devices", null, registerBody(code))).status).toBe(201);
    const again = await inject("POST", "/recipient-devices", null, registerBody(code));
    expect(again.status).toBe(409);
    expect(again.body.error?.code).toBe("REGISTRATION_CODE_USED");
  });

  it("만료된 코드와 없는 코드는 409 REGISTRATION_CODE_EXPIRED", async () => {
    const recipient = await makeRecipient();
    const { code, codeId } = await issue(recipient.id);
    await db.update(recipientRegistrationCodes).set({ expiresAt: sql`now() - interval '1 second'` }).where(eq(recipientRegistrationCodes.id, codeId));
    const expired = await inject("POST", "/recipient-devices", null, registerBody(code));
    expect([expired.status, expired.body.error?.code]).toEqual([409, "REGISTRATION_CODE_EXPIRED"]);
    const unknown = await inject("POST", "/recipient-devices", null, registerBody("없는코드"));
    expect([unknown.status, unknown.body.error?.code]).toEqual([409, "REGISTRATION_CODE_EXPIRED"]);
  });

  it("같은 코드로 동시에 두 번 교환하면 한 번만 성공하고 폰 행은 하나다", async () => {
    const recipient = await makeRecipient();
    const { code } = await issue(recipient.id);
    const results = await Promise.all([inject("POST", "/recipient-devices", null, registerBody(code)), inject("POST", "/recipient-devices", null, registerBody(code))]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await db.select().from(recipientDevices).where(eq(recipientDevices.recipientId, recipient.id))).toHaveLength(1);
  });

  it("모르는 필드나 형식이 틀린 본문은 400", async () => {
    expect((await inject("POST", "/recipient-devices", null, { code: "x", appVersion: "1.0.0" })).status).toBe(400);
    expect((await inject("POST", "/recipient-devices", null, { ...registerBody("x"), name: "홍길동" })).status).toBe(400);
  });

  // ── 연결 끊기 ─────────────────────────────────────────────────────────
  it("관리자가 연결을 끊으면 다음 요청이 401 DEVICE_TOKEN_REVOKED, 감사 로그는 처음 한 번", async () => {
    const recipient = await makeRecipient();
    const phone = await registerPhone(recipient.id);
    expect((await inject("GET", "/recipient-devices/me", phone.recipientDeviceToken)).status).toBe(200);
    const revoked = await inject("POST", `/recipient-devices/${phone.recipientDeviceId}/revocation`, adminToken);
    expect(revoked.status).toBe(200);
    const first = RecipientDeviceRevocationResponse.parse(revoked.body.data);
    const me = await inject("GET", "/recipient-devices/me", phone.recipientDeviceToken);
    expect([me.status, me.body.error?.code]).toEqual([401, "DEVICE_TOKEN_REVOKED"]);
    // 푸시 토큰 경로와 다른 경로도 같다
    const push = await inject("POST", "/push-tokens", phone.recipientDeviceToken, { fcmToken: "x", platform: "ANDROID", isNotificationEnabled: true, isEmergencyChannelEnabled: true });
    expect([push.status, push.body.error?.code]).toEqual([401, "DEVICE_TOKEN_REVOKED"]);
    // 다시 끊으면 처음 시각
    const again = await inject("POST", `/recipient-devices/${phone.recipientDeviceId}/revocation`, adminToken);
    expect(RecipientDeviceRevocationResponse.parse(again.body.data).revokedAt).toBe(first.revokedAt);
    const rows = await db.select().from(auditLogs).where(eq(auditLogs.targetId, recipient.id));
    expect(rows.filter((row) => row.action === "RECIPIENT_PHONE_DISCONNECTED")).toHaveLength(1);
    // 행은 지우지 않는다
    const [row] = await db.select().from(recipientDevices).where(eq(recipientDevices.id, phone.recipientDeviceId));
    expect(row!.revokedAt).not.toBeNull();
    expect(row!.revokedBy).not.toBeNull();
  });

  it("배정되지 않은 생활지원사는 끊을 수 없다(403 RECIPIENT_NOT_ASSIGNED), 사회복지사·보호자·폰은 403 AUTH_ROLE_FORBIDDEN, 없는 폰은 404 (#958)", async () => {
    const recipient = await makeRecipient();
    const phone = await registerPhone(recipient.id);
    const path = `/recipient-devices/${phone.recipientDeviceId}/revocation`;
    const unassigned = await inject("POST", path, careWorkerToken);
    expect([unassigned.status, unassigned.body.error?.code]).toEqual([403, "RECIPIENT_NOT_ASSIGNED"]);
    for (const token of [(await assignedUser(recipient.id, "SOCIAL_WORKER")).token, (await makeUser("GUARDIAN")).token, phone.recipientDeviceToken]) {
      const res = await inject("POST", path, token);
      expect([res.status, res.body.error?.code]).toEqual([403, "AUTH_ROLE_FORBIDDEN"]);
    }
    const [row] = await db.select().from(recipientDevices).where(eq(recipientDevices.id, phone.recipientDeviceId));
    expect(row!.revokedAt).toBeNull();
    expect((await inject("POST", `/recipient-devices/${randomUUID()}/revocation`, adminToken)).status).toBe(404);
    const missing = await inject("POST", `/recipient-devices/${randomUUID()}/revocation`, careWorkerToken);
    expect([missing.status, missing.body.error?.code]).toEqual([403, "RECIPIENT_NOT_ASSIGNED"]);
  });

  it("배정된 생활지원사는 코드 발급·등록 현황·연결 끊기를 하고, 끊기 감사 로그에 역할이 남는다 (F-AUTH-11, #958)", async () => {
    const recipient = await makeRecipient();
    const worker = await assignedUser(recipient.id, "CARE_WORKER");
    const issued = await inject("POST", `/recipients/${recipient.id}/recipient-registration-codes`, worker.token);
    expect([issued.status, issued.body.error]).toEqual([201, undefined]);
    const { code } = RecipientRegistrationCodeCreateResponse.parse(issued.body.data);
    const registered = await inject("POST", "/recipient-devices", null, registerBody(code));
    expect(registered.status).toBe(201);
    const phone = RecipientDeviceRegistrationResponse.parse(registered.body.data);

    const list = await inject("GET", `/recipients/${recipient.id}/recipient-devices`, worker.token);
    expect(list.status).toBe(200);
    expect((list.body.data as { id: string }[]).map((item) => item.id)).toEqual([phone.recipientDeviceId]);

    const revoked = await inject("POST", `/recipient-devices/${phone.recipientDeviceId}/revocation`, worker.token);
    expect(revoked.status).toBe(200);
    expect(RecipientDeviceRevocationResponse.parse(revoked.body.data).status).toBe("REVOKED");
    expect((await inject("GET", "/recipient-devices/me", phone.recipientDeviceToken)).status).toBe(401);
    const [audit] = (await db.select().from(auditLogs).where(eq(auditLogs.targetId, recipient.id))).filter((row) => row.action === "RECIPIENT_PHONE_DISCONNECTED");
    expect(audit).toMatchObject({ actorType: "USER", actorId: worker.id, detail: { recipientDeviceId: phone.recipientDeviceId, actorRole: "CARE_WORKER" } });

    // 다른 대상자의 폰은 끊지 못한다
    const other = await makeRecipient();
    const otherPhone = await registerPhone(other.id);
    const denied = await inject("POST", `/recipient-devices/${otherPhone.recipientDeviceId}/revocation`, worker.token);
    expect([denied.status, denied.body.error?.code]).toEqual([403, "RECIPIENT_NOT_ASSIGNED"]);
    const deniedList = await inject("GET", `/recipients/${other.id}/recipient-devices`, worker.token);
    expect([deniedList.status, deniedList.body.error?.code]).toEqual([403, "RECIPIENT_NOT_ASSIGNED"]);
  });

  it("연결을 끊으면 그 폰의 푸시 토큰만 지우고, 같은 대상자의 다른 폰·사용자 토큰은 남는다. 감사 로그에는 지운 수만 있다 (#1003)", async () => {
    const recipient = await makeRecipient();
    const phone = await registerPhone(recipient.id);
    const otherPhone = await registerPhone(recipient.id);
    const worker = await assignedUser(recipient.id, "CARE_WORKER");
    const pushBody = (fcmToken: string) => ({ fcmToken, platform: "ANDROID", isNotificationEnabled: true, isEmergencyChannelEnabled: true });
    const phoneFcm = [`fcm-${randomUUID()}`, `fcm-${randomUUID()}`];
    for (const fcmToken of phoneFcm) {
      expect((await inject("POST", "/push-tokens", phone.recipientDeviceToken, pushBody(fcmToken))).status).toBe(201);
    }
    const otherFcm = `fcm-${randomUUID()}`;
    const workerFcm = `fcm-${randomUUID()}`;
    expect((await inject("POST", "/push-tokens", otherPhone.recipientDeviceToken, pushBody(otherFcm))).status).toBe(201);
    expect((await inject("POST", "/push-tokens", worker.token, pushBody(workerFcm))).status).toBe(201);

    const revoked = await inject("POST", `/recipient-devices/${phone.recipientDeviceId}/revocation`, adminToken);
    expect(revoked.status).toBe(200);

    expect(await db.select().from(pushTokens).where(eq(pushTokens.recipientDeviceId, phone.recipientDeviceId))).toHaveLength(0);
    expect((await db.select().from(pushTokens).where(eq(pushTokens.recipientDeviceId, otherPhone.recipientDeviceId))).map((row) => row.fcmToken)).toEqual([otherFcm]);
    expect((await db.select().from(pushTokens).where(eq(pushTokens.userId, worker.id))).map((row) => row.fcmToken)).toEqual([workerFcm]);

    const [audit] = (await db.select().from(auditLogs).where(eq(auditLogs.targetId, recipient.id))).filter((row) => row.action === "RECIPIENT_PHONE_DISCONNECTED");
    expect(audit!.detail).toEqual({ recipientDeviceId: phone.recipientDeviceId, actorRole: "ADMIN", deletedPushTokenCount: 2 });
    // 토큰 값은 감사 로그와 로그에 없다
    for (const fcmToken of phoneFcm) {
      expect(JSON.stringify(audit)).not.toContain(fcmToken);
      expect(logLines.join("\n")).not.toContain(fcmToken);
    }

    // 다시 끊어도 남은 토큰은 그대로이고 감사 로그는 늘지 않는다
    expect((await inject("POST", `/recipient-devices/${phone.recipientDeviceId}/revocation`, adminToken)).status).toBe(200);
    expect(await db.select().from(pushTokens).where(eq(pushTokens.recipientDeviceId, otherPhone.recipientDeviceId))).toHaveLength(1);
    expect((await db.select().from(auditLogs).where(eq(auditLogs.targetId, recipient.id))).filter((row) => row.action === "RECIPIENT_PHONE_DISCONNECTED")).toHaveLength(1);
  });

  it("끊은 폰을 다시 쓰려면 새 코드로 새 폰으로 등록한다", async () => {
    const recipient = await makeRecipient();
    const phone = await registerPhone(recipient.id);
    await inject("POST", `/recipient-devices/${phone.recipientDeviceId}/revocation`, adminToken);
    const again = await registerPhone(recipient.id);
    expect(again.recipientDeviceId).not.toBe(phone.recipientDeviceId);
    expect((await inject("GET", "/recipient-devices/me", again.recipientDeviceToken)).status).toBe(200);
  });

  // ── 대상자 폰 토큰의 권한 ─────────────────────────────────────────────
  it("대상자 폰 토큰으로 관리자·담당자 API를 부르면 403이다", async () => {
    const recipient = await makeRecipient();
    const phone = await registerPhone(recipient.id);
    const list = await inject("GET", `/recipients/${recipient.id}/recipient-devices`, phone.recipientDeviceToken);
    expect([list.status, list.body.error?.code]).toEqual([403, "AUTH_ROLE_FORBIDDEN"]);
    const issued = await inject("POST", `/recipients/${recipient.id}/recipient-registration-codes`, phone.recipientDeviceToken);
    expect(issued.status).toBe(403);
  });

  it("대상자 폰 토큰으로 roles를 비운 경로와 사건 목록을 불러도 403이다", async () => {
    const recipient = await makeRecipient();
    const phone = await registerPhone(recipient.id);
    for (const path of ["/users/me", "/incidents"]) {
      const res = await inject("GET", path, phone.recipientDeviceToken);
      expect([path, res.status, res.body.error?.code]).toEqual([path, 403, "AUTH_ROLE_FORBIDDEN"]);
    }
  });

  it("모르는 토큰·사용자 토큰으로 me를 부르면 401", async () => {
    expect((await inject("GET", "/recipient-devices/me", null)).status).toBe(401);
    expect((await inject("GET", "/recipient-devices/me", adminToken)).status).toBe(401);
    const forged = signRecipientDeviceToken({ recipientDeviceId: randomUUID(), tokenId: randomUUID() }, SECRET);
    expect((await inject("GET", "/recipient-devices/me", forged)).status).toBe(401);
    const wrongKey = signRecipientDeviceToken({ recipientDeviceId: randomUUID(), tokenId: randomUUID() }, "다른-서명-키");
    expect((await inject("GET", "/recipient-devices/me", wrongKey)).status).toBe(401);
  });

  it("토큰 식별자가 다르면 같은 폰 ID여도 401이다", async () => {
    const recipient = await makeRecipient();
    const phone = await registerPhone(recipient.id);
    const replaced = signRecipientDeviceToken({ recipientDeviceId: phone.recipientDeviceId, tokenId: randomUUID() }, SECRET);
    expect((await inject("GET", "/recipient-devices/me", replaced)).status).toBe(401);
  });

  // ── 현황 ──────────────────────────────────────────────────────────────
  it("등록 현황은 관리자가 보고(배정되지 않은 생활지원사는 403), 최신순 커서로 나뉘며 토큰 관련 칸이 없다", async () => {
    const recipient = await makeRecipient();
    const a = await registerPhone(recipient.id);
    const b = await registerPhone(recipient.id);
    await inject("POST", `/recipient-devices/${a.recipientDeviceId}/revocation`, adminToken);
    const page1 = await inject("GET", `/recipients/${recipient.id}/recipient-devices?limit=1`, adminToken);
    expect(page1.status).toBe(200);
    const first = RecipientDeviceListItem.parse(page1.body.data[0]);
    expect(first.id).toBe(b.recipientDeviceId);
    expect(first.status).toBe("ACTIVE");
    const cursor = (page1.body as unknown as { meta: { nextCursor: string } }).meta.nextCursor;
    expect(cursor).toBeTruthy();
    const page2 = await inject("GET", `/recipients/${recipient.id}/recipient-devices?limit=1&cursor=${encodeURIComponent(cursor)}`, adminToken);
    const second = RecipientDeviceListItem.parse(page2.body.data[0]);
    expect([second.id, second.status]).toEqual([a.recipientDeviceId, "REVOKED"]);
    expect(JSON.stringify(page1.body) + JSON.stringify(page2.body)).not.toMatch(/token|jti/i);
    const unassigned = await inject("GET", `/recipients/${recipient.id}/recipient-devices`, careWorkerToken);
    expect([unassigned.status, unassigned.body.error?.code]).toEqual([403, "RECIPIENT_NOT_ASSIGNED"]);
    const socialWorker = await inject("GET", `/recipients/${recipient.id}/recipient-devices`, (await assignedUser(recipient.id, "SOCIAL_WORKER")).token);
    expect([socialWorker.status, socialWorker.body.error?.code]).toEqual([403, "AUTH_ROLE_FORBIDDEN"]);
    expect((await inject("GET", `/recipients/${randomUUID()}/recipient-devices`, adminToken)).status).toBe(404);
  });

  // ── 푸시 토큰 ─────────────────────────────────────────────────────────
  it("대상자 폰도 푸시 토큰을 등록·보고·삭제한다(주인은 폰), 다른 폰의 토큰은 못 건드린다", async () => {
    const recipient = await makeRecipient();
    const phone = await registerPhone(recipient.id);
    const other = await registerPhone(recipient.id);
    const fcmToken = `fcm-${randomUUID()}`;
    const created = await inject("POST", "/push-tokens", phone.recipientDeviceToken, { fcmToken, platform: "ANDROID", isNotificationEnabled: true, isEmergencyChannelEnabled: false });
    expect(created.status).toBe(201);
    const pushTokenId = created.body.data.pushTokenId as string;
    const [row] = await db.select().from(pushTokens).where(eq(pushTokens.id, pushTokenId));
    expect([row!.userId, row!.recipientDeviceId]).toEqual([null, phone.recipientDeviceId]);
    const patched = await inject("PATCH", `/push-tokens/${pushTokenId}`, phone.recipientDeviceToken, { isNotificationEnabled: true, isEmergencyChannelEnabled: true });
    expect(patched.status).toBe(200);
    expect((await inject("PATCH", `/push-tokens/${pushTokenId}`, other.recipientDeviceToken, { isNotificationEnabled: false, isEmergencyChannelEnabled: false })).status).toBe(404);
    expect((await inject("DELETE", `/push-tokens/${pushTokenId}`, other.recipientDeviceToken)).status).toBe(404);
    expect((await inject("DELETE", `/push-tokens/${pushTokenId}`, phone.recipientDeviceToken)).status).toBe(200);
  });

  it("같은 FCM 토큰을 등록하면 주인이 사용자에서 폰으로 바뀐다", async () => {
    const recipient = await makeRecipient();
    const phone = await registerPhone(recipient.id);
    const fcmToken = `fcm-${randomUUID()}`;
    await inject("POST", "/push-tokens", careWorkerToken, { fcmToken, platform: "ANDROID", isNotificationEnabled: true, isEmergencyChannelEnabled: true });
    await inject("POST", "/push-tokens", phone.recipientDeviceToken, { fcmToken, platform: "ANDROID", isNotificationEnabled: true, isEmergencyChannelEnabled: true });
    const rows = await db.select().from(pushTokens).where(eq(pushTokens.fcmToken, fcmToken));
    expect(rows).toHaveLength(1);
    expect([rows[0]!.userId, rows[0]!.recipientDeviceId]).toEqual([null, phone.recipientDeviceId]);
  });
});
