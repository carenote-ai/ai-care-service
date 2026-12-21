import { randomBytes, randomUUID } from "node:crypto";
import {
  AdminDeviceListItem,
  DeviceListItem,
  DeviceRegistrationCodeCreateResponse,
  DeviceRegistrationCodeStatusResponse,
  DeviceRevocationResponse,
} from "@ai-care/contracts";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppError, createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";
import { createDeviceTokenVerifier, signDeviceToken } from "./device-token.js";
import { consumeDeviceRegistrationCode, hashDeviceRegistrationCode, verifyDeviceRegistrationCode } from "./registration-code.js";

// 이슈 #94 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 등록 코드 교환 API `POST /devices`(#96)는 아직 없어, 이 이슈의 검증·사용 처리 함수를 직접 불러 기기 행을 만듭니다.
// 사람·주소는 모두 가상 값이고, 유효 시간은 설정 파일에서 읽습니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const TTL_MIN = config.auth.device_code_ttl_min;

const { agencies, auditLogs, deviceRegistrationCodes, devices, recipientAssignments, recipients, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: unknown; traceId: string };
  meta?: { nextCursor?: string | null; traceId: string; serverTime?: string };
}

describe.skipIf(!TEST_DB_URL)("기기 등록 코드(QR) 발급과 토큰 폐기 (#94)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  let adminId: string;
  let adminToken: string;
  const logLines: string[] = [];
  /** 폐기 뒤 실시간 연결을 닫으라고 부른 기기 ID */
  const disconnected: string[] = [];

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
    const verifyDeviceToken = createDeviceTokenVerifier(SECRET);
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      deviceManagement: {
        db,
        config,
        logger,
        jwtSecret: SECRET,
        disconnectDevice: async (deviceId) => void disconnected.push(deviceId),
      },
      // 기기 인증 미들웨어(#100·#101)가 폐기한 토큰을 거부하는지 실제 경로로 봅니다.
      deviceEvents: {
        db,
        outbox: createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger }),
        config,
        resolveFallConfig: () => null,
        verifyDeviceToken,
        sendOpsAlert: async () => ({ status: "SENT", attempts: 1 }),
        logger,
      },
    });
    const adminUser = await makeUser("ADMIN", { agencyId: null });
    adminId = adminUser.id;
    adminToken = tokenOf(adminUser.id, "ADMIN");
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
    disconnected.length = 0;
  });

  // ── 도우미 ─────────────────────────────────────────────────────────────
  const tokenOf = (userId: string, role: Role) =>
    issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role, overrides: Partial<typeof users.$inferInsert> = {}) {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: `가상${role}`,
        phoneEnc: "test-only",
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

  async function makeRecipient(name = "가상대상자") {
    const [row] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-${randomBytes(4).toString("hex").toUpperCase()}`,
        name,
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

  /** 그 대상자에 배정된 담당자와 접근 토큰 */
  async function assignedStaff(recipientId: string, role: "CARE_WORKER" | "SOCIAL_WORKER" = "CARE_WORKER") {
    const user = await makeUser(role);
    await db.insert(recipientAssignments).values({ recipientId, userId: user.id, alertPriority: null });
    return { user, token: tokenOf(user.id, role) };
  }

  async function req(method: "GET" | "POST" | "PATCH", url: string, token: string | null, payload?: unknown) {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      payload: payload as object | undefined,
    });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body, raw: res.body, headers: res.headers };
  }

  async function issue(recipientId: string, body: object = { location: "BEDROOM", label: "안방" }) {
    const res = await req("POST", `/recipients/${recipientId}/device-registration-codes`, adminToken, body);
    expect(res.status, res.raw).toBe(201);
    return DeviceRegistrationCodeCreateResponse.parse(res.body.data);
  }

  /** #96의 교환 API가 할 일을 이 이슈의 함수로 대신합니다: 검증 → 기기 행 → 사용 처리(한 트랜잭션). */
  async function exchange(code: string) {
    return db.transaction(async (tx) => {
      const verified = await verifyDeviceRegistrationCode(tx, code);
      const tokenId = randomUUID();
      const [device] = await tx
        .insert(devices)
        .values({ recipientId: verified.recipientId, location: verified.location, label: verified.label, status: "ACTIVE", tokenId, appVersion: "1.0.0" })
        .returning();
      await consumeDeviceRegistrationCode(tx, verified.codeId, device!.id);
      return { deviceId: device!.id, recipientId: verified.recipientId, token: signDeviceToken({ deviceId: device!.id, tokenId }, SECRET), tokenId };
    });
  }

  async function makeDevice(recipientId: string, overrides: Partial<typeof devices.$inferInsert> = {}) {
    const tokenId = randomUUID();
    const [row] = await db
      .insert(devices)
      .values({ recipientId, location: "BEDROOM", label: "안방", status: "ACTIVE", tokenId, appVersion: "1.0.0", ...overrides })
      .returning();
    return { deviceId: row!.id, tokenId, token: signDeviceToken({ deviceId: row!.id, tokenId }, SECRET) };
  }

  const expire = (codeId: string) =>
    db
      .update(deviceRegistrationCodes)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(deviceRegistrationCodes.id, codeId));

  const auditOf = (action: string, targetId: string) =>
    db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.action, action), eq(auditLogs.targetId, targetId)));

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
        appVersion: "1.0.0",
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
  const sendHeartbeat = (device: { deviceId: string; token: string }) =>
    app.inject({ method: "POST", url: `/api/v1/devices/${device.deviceId}/events`, headers: { authorization: `Bearer ${device.token}` }, payload: heartbeat() });

  const codeOf = (body: string) => (JSON.parse(body) as Body).error?.code;

  // ── 등록 코드 발급 ──────────────────────────────────────────────────────
  describe("등록 코드 발급 `POST /recipients/{recipientId}/device-registration-codes`", () => {
    it("관리자가 발급하면 201과 코드·만료 시각을 주고, DB에는 해시만 남는다", async () => {
      const recipient = await makeRecipient();
      const res = await req("POST", `/recipients/${recipient.id}/device-registration-codes`, adminToken, { location: "LIVING_ROOM", label: " 거실 " });
      expect(res.status, res.raw).toBe(201);
      expect(res.headers["cache-control"]).toBe("no-store");
      const data = DeviceRegistrationCodeCreateResponse.parse(res.body.data);
      expect(data.location).toBe("LIVING_ROOM");
      expect(data.label).toBe("거실");

      const [row] = await db.select().from(deviceRegistrationCodes).where(eq(deviceRegistrationCodes.id, data.codeId));
      expect(row!.codeHash).toBe(hashDeviceRegistrationCode(data.code));
      expect(row!.codeHash).not.toContain(data.code);
      expect(JSON.stringify(row)).not.toContain(data.code);
      expect(row!.recipientId).toBe(recipient.id);
      expect(row!.createdBy).toBe(adminId);
      expect(row!.usedAt).toBeNull();
      expect(row!.deviceId).toBeNull();
      // 만료는 DB 시각 기준 설정값(10분) 뒤입니다.
      const [gap] = (await pool.query("SELECT extract(epoch FROM (expires_at - created_at)) AS sec FROM device_registration_codes WHERE id = $1", [data.codeId])).rows;
      expect(Math.round(Number(gap.sec))).toBe(TTL_MIN * 60);
      expect(new Date(data.expiresAt).getTime() - new Date(data.serverTime).getTime()).toBe(TTL_MIN * 60_000);
    });

    it("발급 응답에는 대상자 이름·주소·번호가 없다(QR에 넣을 것은 서버 주소와 코드뿐)", async () => {
      const recipient = await makeRecipient("가상홍길동");
      const res = await req("POST", `/recipients/${recipient.id}/device-registration-codes`, adminToken, { location: "BEDROOM", label: "안방" });
      expect(Object.keys(res.body.data).sort()).toEqual(["code", "codeId", "expiresAt", "label", "location", "serverTime"]);
      expect(res.raw).not.toContain("가상홍길동");
      expect(res.raw).not.toContain(recipient.recipientCode);
      expect(res.raw).not.toContain("가상시");
    });

    it("기기마다 따로 발급한다: 같은 대상자·위치에 두 번 발급하면 코드가 다르다", async () => {
      const recipient = await makeRecipient();
      const first = await issue(recipient.id);
      const second = await issue(recipient.id);
      expect(second.codeId).not.toBe(first.codeId);
      expect(second.code).not.toBe(first.code);
    });

    it("새로 발급하면 같은 관리자가 같은 대상자에게 낸 대기 중 코드는 바로 못 쓴다", async () => {
      const recipient = await makeRecipient();
      const first = await issue(recipient.id);
      const second = await issue(recipient.id, { location: "KITCHEN", label: "주방" });
      await expect(verifyDeviceRegistrationCode(db, first.code)).rejects.toMatchObject({ code: "REGISTRATION_CODE_EXPIRED", httpStatus: 409 });
      const status = DeviceRegistrationCodeStatusResponse.parse((await req("GET", `/device-registration-codes/${first.codeId}`, adminToken)).body.data);
      expect(status.status).toBe("EXPIRED");
      // 새 코드는 그대로 씁니다.
      await expect(verifyDeviceRegistrationCode(db, second.code)).resolves.toMatchObject({ codeId: second.codeId, location: "KITCHEN" });
    });

    it("다른 대상자의 코드, 다른 관리자의 코드, 이미 쓴 코드는 새 발급이 건드리지 않는다", async () => {
      const recipient = await makeRecipient();
      const otherRecipient = await makeRecipient("가상다른대상자");
      const elsewhere = await issue(otherRecipient.id);
      const otherAdmin = await makeUser("ADMIN");
      const byOther = await req("POST", `/recipients/${recipient.id}/device-registration-codes`, tokenOf(otherAdmin.id, "ADMIN"), { location: "BEDROOM", label: "안방" });
      expect(byOther.status, byOther.raw).toBe(201);
      const otherCode = DeviceRegistrationCodeCreateResponse.parse(byOther.body.data);
      const used = await issue(recipient.id);
      // `used`를 발급하면서 이 관리자의 앞 코드만 만료됩니다. 다른 관리자의 코드는 그대로입니다.
      const registered = await exchange(used.code);
      await issue(recipient.id);

      await expect(verifyDeviceRegistrationCode(db, elsewhere.code)).resolves.toMatchObject({ codeId: elsewhere.codeId });
      await expect(verifyDeviceRegistrationCode(db, otherCode.code)).resolves.toMatchObject({ codeId: otherCode.codeId });
      const usedStatus = DeviceRegistrationCodeStatusResponse.parse((await req("GET", `/device-registration-codes/${used.codeId}`, adminToken)).body.data);
      expect(usedStatus).toMatchObject({ status: "USED", device: { id: registered.deviceId } });
    });

    it("발급이 감사 로그에 남고, 감사 로그와 서버 로그에 코드와 해시가 없다", async () => {
      const recipient = await makeRecipient();
      const data = await issue(recipient.id);
      const rows = await auditOf("DEVICE_REGISTRATION_CODE_ISSUED", recipient.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actorType: "USER", actorId: adminId, targetType: "RECIPIENT", result: "SUCCESS" });
      expect(rows[0]!.detail).toEqual({ codeId: data.codeId, location: "BEDROOM", actorRole: "ADMIN" });
      const hash = hashDeviceRegistrationCode(data.code);
      const audits = JSON.stringify(await db.select().from(auditLogs));
      const logs = logLines.join("\n");
      for (const secret of [data.code, hash]) {
        expect(audits).not.toContain(secret);
        expect(logs).not.toContain(secret);
      }
      expect(logs).toContain(data.codeId);
    });

    it("배정된 생활지원사는 발급할 수 있고, 감사 로그에 발급한 사람의 역할이 남는다(#658)", async () => {
      const recipient = await makeRecipient();
      const { user, token } = await assignedStaff(recipient.id);
      const res = await req("POST", `/recipients/${recipient.id}/device-registration-codes`, token, { location: "BEDROOM", label: "안방" });
      expect(res.status, res.raw).toBe(201);
      DeviceRegistrationCodeCreateResponse.parse(res.body.data);
      const byAdmin = await issue(recipient.id);
      const rows = await db
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.action, "DEVICE_REGISTRATION_CODE_ISSUED"), eq(auditLogs.targetId, recipient.id)));
      const roleOf = (codeId: string) => (rows.find((row) => (row.detail as { codeId: string }).codeId === codeId)!.detail as { actorRole: string }).actorRole;
      expect(roleOf(res.body.data.codeId)).toBe("CARE_WORKER");
      expect(roleOf(byAdmin.codeId)).toBe("ADMIN");
      expect(rows.find((row) => row.actorId === user.id)).toBeDefined();
    });

    it("배정되지 않은 생활지원사·사회복지사·보호자는 발급할 수 없다(403, 토큰이 없으면 401)", async () => {
      const recipient = await makeRecipient();
      const body = { location: "BEDROOM", label: "안방" };
      const url = `/recipients/${recipient.id}/device-registration-codes`;
      const unassigned = await assignedStaff((await makeRecipient()).id);
      const social = await assignedStaff(recipient.id, "SOCIAL_WORKER");
      const guardian = await makeUser("GUARDIAN", { agencyId: null });
      const other = await req("POST", url, unassigned.token, body);
      expect(other.status).toBe(403);
      expect(other.body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
      for (const token of [social.token, tokenOf(guardian.id, "GUARDIAN")]) {
        const res = await req("POST", url, token, body);
        expect(res.status).toBe(403);
        expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      }
      expect((await req("POST", url, null, body)).status).toBe(401);
      expect(await db.select().from(deviceRegistrationCodes).where(eq(deviceRegistrationCodes.recipientId, recipient.id))).toHaveLength(0);
    });

    it("없는 대상자는 404, 모르는 위치 라벨과 빈 표시 이름은 400이다", async () => {
      const recipient = await makeRecipient();
      expect((await req("POST", `/recipients/${randomUUID()}/device-registration-codes`, adminToken, { location: "BEDROOM", label: "안방" })).status).toBe(404);
      const url = `/recipients/${recipient.id}/device-registration-codes`;
      expect((await req("POST", url, adminToken, { location: "ROOF", label: "안방" })).body.error?.code).toBe("VALIDATION_FAILED");
      expect((await req("POST", url, adminToken, { location: "BEDROOM", label: " " })).body.error?.code).toBe("VALIDATION_FAILED");
    });
  });

  // ── 등록 코드 검증 함수 (#96이 부름) ─────────────────────────────────────
  describe("등록 코드 검증 함수", () => {
    it("유효한 코드는 묶인 대상자와 위치 라벨을 돌려준다", async () => {
      const recipient = await makeRecipient();
      const data = await issue(recipient.id, { location: "KITCHEN", label: "주방" });
      await expect(verifyDeviceRegistrationCode(db, data.code)).resolves.toMatchObject({
        codeId: data.codeId,
        recipientId: recipient.id,
        location: "KITCHEN",
        label: "주방",
      });
    });

    it("유효 시간이 지난 코드는 409 `REGISTRATION_CODE_EXPIRED`로 거절한다", async () => {
      const data = await issue((await makeRecipient()).id);
      await expire(data.codeId);
      const error = await verifyDeviceRegistrationCode(db, data.code).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AppError);
      expect(error).toMatchObject({ code: "REGISTRATION_CODE_EXPIRED", httpStatus: 409 });
    });

    it("쓴 코드는 409 `REGISTRATION_CODE_USED`로 거절한다(만료 시각이 지나도 같다)", async () => {
      const data = await issue((await makeRecipient()).id);
      await exchange(data.code);
      await expect(verifyDeviceRegistrationCode(db, data.code)).rejects.toMatchObject({ code: "REGISTRATION_CODE_USED", httpStatus: 409 });
      await expire(data.codeId);
      await expect(verifyDeviceRegistrationCode(db, data.code)).rejects.toMatchObject({ code: "REGISTRATION_CODE_USED" });
    });

    it("없는 코드와 해시 값 자체는 통과하지 못한다", async () => {
      const data = await issue((await makeRecipient()).id);
      await expect(verifyDeviceRegistrationCode(db, "no-such-code")).rejects.toMatchObject({ code: "REGISTRATION_CODE_EXPIRED" });
      // DB가 새어 해시를 알아도 그 값으로는 등록할 수 없습니다.
      await expect(verifyDeviceRegistrationCode(db, hashDeviceRegistrationCode(data.code))).rejects.toMatchObject({ code: "REGISTRATION_CODE_EXPIRED" });
    });

    it("1회용: 같은 코드로 동시에 두 번 등록해도 한 번만 성공하고 기기는 1대만 생긴다", async () => {
      const recipient = await makeRecipient();
      const data = await issue(recipient.id);
      const results = await Promise.allSettled([exchange(data.code), exchange(data.code)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(rejected.reason).toMatchObject({ code: "REGISTRATION_CODE_USED" });
      expect(await db.select().from(devices).where(eq(devices.recipientId, recipient.id))).toHaveLength(1);
    });

    it("검증한 뒤 사용 처리 전에 만료되면 사용 처리가 거절한다", async () => {
      const data = await issue((await makeRecipient()).id);
      const verified = await verifyDeviceRegistrationCode(db, data.code);
      await expire(data.codeId);
      const device = await makeDevice(verified.recipientId);
      await expect(consumeDeviceRegistrationCode(db, verified.codeId, device.deviceId)).rejects.toMatchObject({ code: "REGISTRATION_CODE_EXPIRED" });
    });
  });

  // ── 등록 코드 상태 조회 ──────────────────────────────────────────────────
  describe("등록 코드 상태 `GET /device-registration-codes/{codeId}`", () => {
    it("발급 직후 대기, 기기 등록 뒤 사용됨과 기기 ID, 유효 시간 뒤 만료를 돌려준다", async () => {
      const recipient = await makeRecipient();
      const data = await issue(recipient.id, { location: "ENTRANCE", label: "현관" });
      const url = `/device-registration-codes/${data.codeId}`;

      const pending = await req("GET", url, adminToken);
      expect(pending.status, pending.raw).toBe(200);
      expect(DeviceRegistrationCodeStatusResponse.parse(pending.body.data)).toMatchObject({ codeId: data.codeId, recipientId: recipient.id, status: "PENDING", usedAt: null, device: null });

      const registered = await exchange(data.code);
      const used = DeviceRegistrationCodeStatusResponse.parse((await req("GET", url, adminToken)).body.data);
      expect(used.status).toBe("USED");
      expect(used.usedAt).not.toBeNull();
      expect(used.device).toEqual({ id: registered.deviceId, location: "ENTRANCE", label: "현관" });

      const other = await issue(recipient.id);
      await expire(other.codeId);
      const expired = DeviceRegistrationCodeStatusResponse.parse((await req("GET", `/device-registration-codes/${other.codeId}`, adminToken)).body.data);
      expect(expired).toMatchObject({ status: "EXPIRED", device: null });
    });

    it("상태 응답에 코드 원문과 해시가 없다", async () => {
      const data = await issue((await makeRecipient()).id);
      const res = await req("GET", `/device-registration-codes/${data.codeId}`, adminToken);
      expect(res.raw).not.toContain(data.code);
      expect(res.raw).not.toContain(hashDeviceRegistrationCode(data.code));
      expect(Object.keys(res.body.data).sort()).toEqual(["codeId", "device", "expiresAt", "recipientId", "serverTime", "status", "usedAt"]);
    });

    it("배정된 생활지원사도 코드 상태를 보고, 배정되지 않은 생활지원사와 사회복지사는 403이다(#658)", async () => {
      const recipient = await makeRecipient();
      const data = await issue(recipient.id);
      const url = `/device-registration-codes/${data.codeId}`;
      const assigned = await assignedStaff(recipient.id);
      expect((await req("GET", url, assigned.token)).status).toBe(200);
      const unassigned = await assignedStaff((await makeRecipient()).id);
      expect((await req("GET", url, unassigned.token)).body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
      // 없는 코드도 배정되지 않은 코드와 같게 답해, 코드가 있는지 알려 주지 않습니다.
      expect((await req("GET", `/device-registration-codes/${randomUUID()}`, unassigned.token)).body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
      const social = await assignedStaff(recipient.id, "SOCIAL_WORKER");
      expect((await req("GET", url, social.token)).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      expect((await req("GET", `/device-registration-codes/${randomUUID()}`, adminToken)).status).toBe(404);
    });
  });

  // ── 기기 목록 ────────────────────────────────────────────────────────────
  describe("기기 목록", () => {
    it("배정된 담당자는 그 대상자의 기기만 받는다", async () => {
      const mine = await makeRecipient();
      const others = await makeRecipient();
      const a = await makeDevice(mine.id, { location: "BEDROOM", label: "안방" });
      const b = await makeDevice(mine.id, { location: "KITCHEN", label: "주방" });
      await makeDevice(others.id, { label: "다른 집" });
      const { token } = await assignedStaff(mine.id);

      const res = await req("GET", `/recipients/${mine.id}/devices`, token);
      expect(res.status, res.raw).toBe(200);
      const items = (res.body.data as unknown[]).map((item) => DeviceListItem.parse(item));
      expect(items.map((item) => item.id).sort()).toEqual([a.deviceId, b.deviceId].sort());
      expect(items.every((item) => item.recipientId === mine.id)).toBe(true);
      // 첫 heartbeat 전의 기기는 끊김입니다(#99의 판정 함수 그대로).
      expect(items[0]!.health.connection).toBe("OFFLINE");
    });

    it("배정되지 않은 담당자는 403 `RECIPIENT_NOT_ASSIGNED`, 보호자는 403이다", async () => {
      const recipient = await makeRecipient();
      const elsewhere = await makeRecipient();
      await makeDevice(recipient.id);
      const { token } = await assignedStaff(elsewhere.id);
      const res = await req("GET", `/recipients/${recipient.id}/devices`, token);
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
      const guardian = await makeUser("GUARDIAN", { agencyId: null });
      expect((await req("GET", `/recipients/${recipient.id}/devices`, tokenOf(guardian.id, "GUARDIAN"))).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      // 전체 목록은 관리자만입니다.
      expect((await req("GET", "/devices", token)).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
    });

    it("관리자는 전체 기기를 대상자 번호·이름과 함께 받고, 커서로 다음 쪽을 잇는다", async () => {
      const first = await makeRecipient("가상하나");
      const second = await makeRecipient("가상둘");
      const made = [await makeDevice(first.id), await makeDevice(second.id), await makeDevice(second.id, { label: "거실", location: "LIVING_ROOM" })];

      const seen: string[] = [];
      let cursor: string | null | undefined;
      let pages = 0;
      do {
        const res = await req("GET", `/devices?limit=2${cursor ? `&cursor=${cursor}` : ""}`, adminToken);
        expect(res.status, res.raw).toBe(200);
        const items = (res.body.data as unknown[]).map((item) => AdminDeviceListItem.parse(item));
        expect(items.length).toBeLessThanOrEqual(2);
        seen.push(...items.map((item) => item.id));
        cursor = res.body.meta?.nextCursor;
        pages += 1;
      } while (cursor && pages < 50);
      expect(new Set(seen).size).toBe(seen.length);
      for (const device of made) {
        expect(seen).toContain(device.deviceId);
      }
      const all = await req("GET", "/devices?limit=100", adminToken);
      const item = (all.body.data as AdminDeviceListItem[]).find((d) => d.id === made[0]!.deviceId)!;
      expect(item).toMatchObject({ recipientId: first.id, recipientCode: first.recipientCode, recipientName: "가상하나" });
    });

    it("등록 시각이 마이크로초까지 같은 기기들도 쪽 경계에서 빠지거나 겹치지 않는다", async () => {
      // 한 트랜잭션에서 넣은 기기들은 `created_at`(`now()`)이 완전히 같습니다. 커서를 밀리초로 자르면 다음 쪽이 이 줄들을 건너뜁니다.
      const recipient = await makeRecipient("가상동시등록");
      const inserted = await db
        .insert(devices)
        .values(
          ["하나", "둘", "셋", "넷", "다섯"].map((label) => ({
            recipientId: recipient.id,
            location: "BEDROOM" as const,
            label,
            status: "ACTIVE" as const,
            tokenId: randomUUID(),
            appVersion: "1.0.0",
            createdAt: sql`'2026-12-01 00:00:00.123456+00'::timestamptz`,
          })),
        )
        .returning({ id: devices.id });
      const expected = inserted.map((row) => row.id).sort();

      for (const base of [`/recipients/${recipient.id}/devices`, "/devices"]) {
        const seen: string[] = [];
        let cursor: string | null | undefined;
        let pages = 0;
        do {
          const res = await req("GET", `${base}?limit=2${cursor ? `&cursor=${cursor}` : ""}`, adminToken);
          expect(res.status, res.raw).toBe(200);
          seen.push(...(res.body.data as { id: string; recipientId: string }[]).filter((item) => item.recipientId === recipient.id).map((item) => item.id));
          cursor = res.body.meta?.nextCursor;
          pages += 1;
        } while (cursor && pages < 100);
        expect([...seen].sort(), base).toEqual(expected);
      }
    });

    it("모양이 맞지 않는 커서는 400이다", async () => {
      const bad = Buffer.from(JSON.stringify({ createdAt: "2026-12-01'; DROP TABLE devices; --", id: randomUUID() })).toString("base64url");
      expect((await req("GET", `/devices?cursor=${bad}`, adminToken)).status).toBe(400);
      expect((await req("GET", "/devices?cursor=not-a-cursor", adminToken)).status).toBe(400);
    });

    it("관리자도 대상자별 목록을 볼 수 있고 없는 대상자는 404다", async () => {
      const recipient = await makeRecipient();
      const device = await makeDevice(recipient.id);
      const res = await req("GET", `/recipients/${recipient.id}/devices`, adminToken);
      expect((res.body.data as DeviceListItem[]).map((d) => d.id)).toEqual([device.deviceId]);
      expect((await req("GET", `/recipients/${randomUUID()}/devices`, adminToken)).status).toBe(404);
    });

    it("목록 응답에 토큰 식별자·FCM 토큰·주소가 없다(허용 목록)", async () => {
      const recipient = await makeRecipient();
      const fcmToken = `fcm-${randomBytes(12).toString("hex")}`;
      const device = await makeDevice(recipient.id, { fcmToken });
      const { token } = await assignedStaff(recipient.id);
      const forStaff = await req("GET", `/recipients/${recipient.id}/devices`, token);
      const forAdmin = await req("GET", "/devices?limit=100", adminToken);
      for (const res of [forStaff, forAdmin]) {
        expect(res.raw).not.toContain(device.tokenId);
        expect(res.raw).not.toContain(fcmToken);
        expect(res.raw).not.toContain("가상시");
        expect(res.raw).not.toContain("tokenId");
      }
      expect(Object.keys((forStaff.body.data as object[])[0]!).sort()).toEqual(["health", "id", "isDemoModeAllowed", "label", "location", "recipientId", "registeredAt", "revokedAt", "status"]);
      // 담당자용 항목에는 대상자 이름이 없습니다.
      expect(forStaff.raw).not.toContain(recipient.name);
    });
  });

  // ── 위치 라벨 수정 ───────────────────────────────────────────────────────
  describe("위치 라벨 수정 `PATCH /devices/{deviceId}`", () => {
    it("관리자가 위치 라벨과 표시 이름을 고친다", async () => {
      const recipient = await makeRecipient();
      const device = await makeDevice(recipient.id);
      const res = await req("PATCH", `/devices/${device.deviceId}`, adminToken, { location: "LIVING_ROOM", label: "거실" });
      expect(res.status, res.raw).toBe(200);
      expect(DeviceListItem.parse(res.body.data)).toMatchObject({ id: device.deviceId, location: "LIVING_ROOM", label: "거실", status: "ACTIVE" });
      const [row] = await db.select().from(devices).where(eq(devices.id, device.deviceId));
      expect(row).toMatchObject({ location: "LIVING_ROOM", label: "거실", tokenId: device.tokenId, status: "ACTIVE" });
    });

    it("배정된 생활지원사가 위치 라벨과 표시 이름을 고친다. 다른 대상자의 기기는 403 `RECIPIENT_NOT_ASSIGNED` (F-DEV-05, #958)", async () => {
      const recipient = await makeRecipient();
      const device = await makeDevice(recipient.id);
      const { token } = await assignedStaff(recipient.id);
      const res = await req("PATCH", `/devices/${device.deviceId}`, token, { location: "LIVING_ROOM", label: "거실" });
      expect(res.status, res.raw).toBe(200);
      expect(DeviceListItem.parse(res.body.data)).toMatchObject({ id: device.deviceId, location: "LIVING_ROOM", label: "거실", isDemoModeAllowed: false });

      const other = await makeDevice((await makeRecipient()).id);
      const denied = await req("PATCH", `/devices/${other.deviceId}`, token, { label: "거실" });
      expect([denied.status, denied.body.error?.code]).toEqual([403, "RECIPIENT_NOT_ASSIGNED"]);
      const missing = await req("PATCH", `/devices/${randomUUID()}`, token, { label: "거실" });
      expect([missing.status, missing.body.error?.code]).toEqual([403, "RECIPIENT_NOT_ASSIGNED"]);
      const [row] = await db.select().from(devices).where(eq(devices.id, other.deviceId));
      expect(row).toMatchObject({ location: "BEDROOM", label: "안방" });
    });

    it("사회복지사(배정돼도)·보호자는 403 `AUTH_ROLE_FORBIDDEN`, 빈 요청은 400, 없는 기기는 404다 (#958)", async () => {
      const recipient = await makeRecipient();
      const device = await makeDevice(recipient.id);
      const { token } = await assignedStaff(recipient.id, "SOCIAL_WORKER");
      expect((await req("PATCH", `/devices/${device.deviceId}`, token, { label: "거실" })).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      const guardian = await makeUser("GUARDIAN", { agencyId: null });
      expect((await req("PATCH", `/devices/${device.deviceId}`, tokenOf(guardian.id, "GUARDIAN"), { label: "거실" })).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      expect((await req("PATCH", `/devices/${device.deviceId}`, adminToken, {})).body.error?.code).toBe("VALIDATION_FAILED");
      expect((await req("PATCH", `/devices/${randomUUID()}`, adminToken, { label: "거실" })).status).toBe(404);
      // 상태는 이 경로로 바꿀 수 없습니다(폐기는 `/revocation`만).
      await req("PATCH", `/devices/${device.deviceId}`, adminToken, { label: "거실", status: "REVOKED" });
      const [row] = await db.select().from(devices).where(eq(devices.id, device.deviceId));
      expect(row!.status).toBe("ACTIVE");
    });

    it("폐기한 기기는 고칠 수 없다(화면에서만 숨기지 않고 서버가 막는다)", async () => {
      const recipient = await makeRecipient();
      const device = await makeDevice(recipient.id);
      expect((await req("POST", `/devices/${device.deviceId}/revocation`, adminToken)).status).toBe(200);
      const res = await req("PATCH", `/devices/${device.deviceId}`, adminToken, { location: "KITCHEN", label: "주방" });
      expect(res.status, res.raw).toBe(404);
      const [row] = await db.select().from(devices).where(eq(devices.id, device.deviceId));
      expect(row).toMatchObject({ location: "BEDROOM", label: "안방", status: "REVOKED" });
    });

    it("관리자가 데모 모드 허용을 켜고 끈다. 다른 칸은 그대로다 (#162)", async () => {
      const recipient = await makeRecipient();
      const device = await makeDevice(recipient.id);
      const on = await req("PATCH", `/devices/${device.deviceId}`, adminToken, { isDemoModeAllowed: true });
      expect(on.status, on.raw).toBe(200);
      expect(DeviceListItem.parse(on.body.data)).toMatchObject({ id: device.deviceId, isDemoModeAllowed: true, location: "BEDROOM", label: "안방" });
      const [onRow] = await db.select().from(devices).where(eq(devices.id, device.deviceId));
      expect(onRow).toMatchObject({ isDemoModeAllowed: true, location: "BEDROOM", label: "안방", status: "ACTIVE" });

      const off = await req("PATCH", `/devices/${device.deviceId}`, adminToken, { isDemoModeAllowed: false });
      expect(off.status, off.raw).toBe(200);
      expect(DeviceListItem.parse(off.body.data).isDemoModeAllowed).toBe(false);
      const [offRow] = await db.select().from(devices).where(eq(devices.id, device.deviceId));
      expect(offRow!.isDemoModeAllowed).toBe(false);
    });

    it("담당자는 데모 모드 허용을 켤 수 없고, 폐기한 기기는 켤 수 없다 (#162)", async () => {
      const recipient = await makeRecipient();
      const device = await makeDevice(recipient.id);
      const { token } = await assignedStaff(recipient.id);
      expect((await req("PATCH", `/devices/${device.deviceId}`, token, { isDemoModeAllowed: true })).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      // 배정된 생활지원사가 표시 이름과 함께 보내도 아무것도 바꾸지 않는다(#958)
      expect((await req("PATCH", `/devices/${device.deviceId}`, token, { label: "거실", isDemoModeAllowed: true })).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      const [unchanged] = await db.select().from(devices).where(eq(devices.id, device.deviceId));
      expect(unchanged).toMatchObject({ label: "안방", isDemoModeAllowed: false });
      expect((await req("PATCH", `/devices/${device.deviceId}`, adminToken, { isDemoModeAllowed: "yes" })).body.error?.code).toBe("VALIDATION_FAILED");
      expect((await req("POST", `/devices/${device.deviceId}/revocation`, adminToken)).status).toBe(200);
      expect((await req("PATCH", `/devices/${device.deviceId}`, adminToken, { isDemoModeAllowed: true })).status).toBe(404);
      const [row] = await db.select().from(devices).where(eq(devices.id, device.deviceId));
      expect(row!.isDemoModeAllowed).toBe(false);
    });
  });

  // ── 토큰 폐기 ────────────────────────────────────────────────────────────
  describe("토큰 폐기 `POST /devices/{deviceId}/revocation`", () => {
    it("폐기하면 그 토큰의 다음 요청부터 기기 인증이 401 `DEVICE_TOKEN_REVOKED`로 거부한다", async () => {
      const recipient = await makeRecipient();
      const device = await makeDevice(recipient.id);
      expect((await sendHeartbeat(device)).statusCode).toBe(200);

      const res = await req("POST", `/devices/${device.deviceId}/revocation`, adminToken);
      expect(res.status, res.raw).toBe(200);
      const data = DeviceRevocationResponse.parse(res.body.data);
      expect(data.id).toBe(device.deviceId);

      const rejected = await sendHeartbeat(device);
      expect(rejected.statusCode).toBe(401);
      expect(codeOf(rejected.body)).toBe("DEVICE_TOKEN_REVOKED");
      const [row] = await db.select().from(devices).where(eq(devices.id, device.deviceId));
      expect(row!.status).toBe("REVOKED");
      expect(row!.revokedAt?.toISOString()).toBe(new Date(data.revokedAt).toISOString());
      // 폐기는 인증 실패로 적지 않습니다(끊김 표시의 "인증 실패"와 구분).
      expect(row!.authFailedAt).toBeNull();
    });

    it("폐기가 감사 로그에 한 줄 남고, 열린 실시간 연결을 닫으라고 알린다", async () => {
      const recipient = await makeRecipient();
      const device = await makeDevice(recipient.id);
      await req("POST", `/devices/${device.deviceId}/revocation`, adminToken);
      const rows = await auditOf("DEVICE_TOKEN_REVOKED", device.deviceId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actorType: "USER", actorId: adminId, targetType: "DEVICE", result: "SUCCESS", detail: { recipientId: recipient.id } });
      expect(disconnected).toEqual([device.deviceId]);
      // 감사 로그와 서버 로그에 토큰과 토큰 식별자가 없습니다.
      const audits = JSON.stringify(await db.select().from(auditLogs));
      const logs = logLines.join("\n");
      for (const secret of [device.token, device.tokenId]) {
        expect(audits).not.toContain(secret);
        expect(logs).not.toContain(secret);
      }
    });

    it("다시 폐기해도 처음 폐기 시각 그대로이고 감사 로그는 한 줄이다", async () => {
      const device = await makeDevice((await makeRecipient()).id);
      const first = await req("POST", `/devices/${device.deviceId}/revocation`, adminToken);
      disconnected.length = 0;
      const second = await req("POST", `/devices/${device.deviceId}/revocation`, adminToken);
      expect(second.status).toBe(200);
      expect(second.body.data).toEqual(first.body.data);
      expect(await auditOf("DEVICE_TOKEN_REVOKED", device.deviceId)).toHaveLength(1);
      expect(disconnected).toEqual([]);
    });

    it("배정된 생활지원사가 폐기하면 401로 거부되고, 감사 로그에 역할이 남고, 실시간 연결을 닫으라고 알린다 (F-DEV-05, #958)", async () => {
      const recipient = await makeRecipient();
      const device = await makeDevice(recipient.id);
      const { user, token } = await assignedStaff(recipient.id);
      const res = await req("POST", `/devices/${device.deviceId}/revocation`, token);
      expect(res.status, res.raw).toBe(200);
      expect(DeviceRevocationResponse.parse(res.body.data).id).toBe(device.deviceId);
      expect((await sendHeartbeat(device)).statusCode).toBe(401);
      const rows = await auditOf("DEVICE_TOKEN_REVOKED", device.deviceId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actorType: "USER", actorId: user.id, detail: { recipientId: recipient.id, actorRole: "CARE_WORKER" } });
      expect(disconnected).toEqual([device.deviceId]);
    });

    it("배정되지 않은 생활지원사는 403 `RECIPIENT_NOT_ASSIGNED`, 사회복지사·보호자는 403 `AUTH_ROLE_FORBIDDEN`이고 기기는 그대로 동작한다 (#958)", async () => {
      const recipient = await makeRecipient();
      const device = await makeDevice(recipient.id);
      await assignedStaff(recipient.id);
      const unassigned = await makeUser("CARE_WORKER");
      const res = await req("POST", `/devices/${device.deviceId}/revocation`, tokenOf(unassigned.id, "CARE_WORKER"));
      expect([res.status, res.body.error?.code]).toEqual([403, "RECIPIENT_NOT_ASSIGNED"]);
      const missing = await req("POST", `/devices/${randomUUID()}/revocation`, tokenOf(unassigned.id, "CARE_WORKER"));
      expect([missing.status, missing.body.error?.code]).toEqual([403, "RECIPIENT_NOT_ASSIGNED"]);
      const guardian = await makeUser("GUARDIAN", { agencyId: null });
      for (const token of [(await assignedStaff(recipient.id, "SOCIAL_WORKER")).token, tokenOf(guardian.id, "GUARDIAN")]) {
        const denied = await req("POST", `/devices/${device.deviceId}/revocation`, token);
        expect([denied.status, denied.body.error?.code]).toEqual([403, "AUTH_ROLE_FORBIDDEN"]);
      }
      expect((await req("POST", `/devices/${device.deviceId}/revocation`, null)).status).toBe(401);
      expect((await sendHeartbeat(device)).statusCode).toBe(200);
      expect(await auditOf("DEVICE_TOKEN_REVOKED", device.deviceId)).toHaveLength(0);
    });

    it("없는 기기는 404다", async () => {
      expect((await req("POST", `/devices/${randomUUID()}/revocation`, adminToken)).status).toBe(404);
    });

    it("실시간 연결을 닫지 못해도 폐기는 끝난다", async () => {
      const failing = await buildApp({
        logger: createLogger({ service: "test", write: () => undefined }),
        checkDatabase: async () => undefined,
        deviceManagement: {
          db,
          config,
          logger: createLogger({ service: "test", write: () => undefined }),
          jwtSecret: SECRET,
          disconnectDevice: async () => {
            throw new Error("redis down");
          },
        },
      });
      const device = await makeDevice((await makeRecipient()).id);
      const res = await failing.inject({ method: "POST", url: `/api/v1/devices/${device.deviceId}/revocation`, headers: { authorization: `Bearer ${adminToken}` } });
      expect(res.statusCode).toBe(200);
      expect((await sendHeartbeat(device)).statusCode).toBe(401);
      await failing.close();
    });

    it("재등록하면 새 기기 ID와 새 토큰으로 동작하고, 폐기한 기기는 목록에 `REVOKED`로 남는다", async () => {
      const recipient = await makeRecipient();
      const old = await exchange((await issue(recipient.id)).code);
      await req("POST", `/devices/${old.deviceId}/revocation`, adminToken);

      const renewed = await exchange((await issue(recipient.id)).code);
      expect(renewed.deviceId).not.toBe(old.deviceId);
      expect((await sendHeartbeat(renewed)).statusCode).toBe(200);
      expect((await sendHeartbeat(old)).statusCode).toBe(401);

      const list = (await req("GET", `/recipients/${recipient.id}/devices`, adminToken)).body.data as DeviceListItem[];
      expect(list.find((d) => d.id === old.deviceId)).toMatchObject({ status: "REVOKED" });
      expect(list.find((d) => d.id === old.deviceId)!.revokedAt).not.toBeNull();
      expect(list.find((d) => d.id === renewed.deviceId)).toMatchObject({ status: "ACTIVE", revokedAt: null });
    });
  });
});
