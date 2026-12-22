import { randomBytes, randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CURRENT_TERMS_VERSION } from "@ai-care/contracts";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox } from "@ai-care/shared/queue";
import { createMemoryRedisHub } from "@ai-care/shared/realtime";
import { buildApp } from "../app.js";

// 이슈 #86(담당자 가입 신청과 승인·반려 — 서버)의 완료 조건을 실제 PostgreSQL로 확인합니다(`TEST_DB_URL`이 있을 때만 돕니다).
// 이름·전화번호·로그인 ID·비밀번호는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
// 가입을 여러 번 하는 시험이라 요청 횟수 제한(#641)은 사실상 끕니다. 제한 자체는 `signup-rate-limit.test.ts`와 아래 "가입 요청 횟수 제한"에서 봅니다.
const NO_SIGNUP_RATE_LIMIT = { redis: createMemoryRedisHub().client(), perMin: Number.MAX_SAFE_INTEGER, redisTimeoutSec: 1 };
const SECRET = randomBytes(24).toString("hex");
const { agencies, auditLogs, notifications, outboxMessages, pushTokens, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type Status = (typeof users.$inferInsert)["status"];

const PASSWORD = "demoPass123";
const PHONE = "010-9999-0001";
/** 마이그레이션 `202612101500_default_agency`(#173)가 넣는 기본 기관. */
const DEFAULT_AGENCY_ID = "20000000-0000-4000-8000-000000000001";

describe.skipIf(!TEST_DB_URL)("담당자 가입 신청과 승인·반려 (#86)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  let otherAgencyId: string;
  let adminToken: string;
  const logLines: string[] = [];
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });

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
    const [a, b] = await db
      .insert(agencies)
      .values([
        { sido: "서울특별시", sigungu: "종로구", name: "가 테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" },
        { sido: "서울특별시", sigungu: "중구", name: "나 다른 기관", reportEmail: "other@example.test", phone: "02-000-0001" },
      ])
      .returning();
    agencyId = a!.id;
    otherAgencyId = b!.id;
    const logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });
    // 아웃박스는 SQS 대신 아무 일도 하지 않는 가짜로 보냅니다. 행이 생겼는지는 `outbox_messages`로 봅니다.
    const outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger });
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      auth: { db, config, jwtSecret: SECRET, webOrigins: [], secureCookie: true, logger },
      signup: { db, cipher, outbox, logger, jwtSecret: SECRET, rateLimit: NO_SIGNUP_RATE_LIMIT },
      agencies: { db, jwtSecret: SECRET },
      pushTokens: { db, jwtSecret: SECRET },
    });
    const adminUser = await makeUser("ADMIN", "ACTIVE", { agencyId: null });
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

  // ── 도우미 ─────────────────────────────────────────────────────────────
  const tokenOf = (userId: string, role: Role) =>
    issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role, status: Status = "ACTIVE", overrides: Partial<typeof users.$inferInsert> = {}) {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}@example.test`,
        passwordHash: "argon2id$test",
        name: `가상${role}`,
        phoneEnc: "test-only",
        role,
        status,
        agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
        ...overrides,
      })
      .returning();
    return row!;
  }

  const newLoginId = () => `applicant-${randomUUID()}@example.test`;
  const signupBody = (overrides: Record<string, unknown> = {}) => ({
    loginId: newLoginId(),
    password: PASSWORD,
    name: "가상 신청자",
    phone: PHONE,
    role: "CARE_WORKER",
    agencyId,
    termsVersion: CURRENT_TERMS_VERSION,
    isTermsAgreed: true,
    isPrivacyAgreed: true,
    ...overrides,
  });
  const signup = (body: Record<string, unknown>) => app.inject({ method: "POST", url: "/api/v1/users", payload: body });
  const decide = (userId: string, body: Record<string, unknown>, token = adminToken) =>
    app.inject({ method: "POST", url: `/api/v1/users/${userId}/approval`, headers: { authorization: `Bearer ${token}` }, payload: body });
  const get = (url: string, token?: string) =>
    app.inject({ method: "GET", url, headers: token ? { authorization: `Bearer ${token}` } : {} });

  /** 가입 신청 → 로그인까지 해서 신청자 ID와 접근 토큰을 돌려줍니다. */
  async function applyAndLogin(overrides: Record<string, unknown> = {}) {
    const body = signupBody(overrides);
    const res = await signup(body);
    expect(res.statusCode).toBe(201);
    const userId = res.json().data.id as string;
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sessions",
      payload: { loginId: body.loginId, password: PASSWORD, clientType: "CARE_APP" },
    });
    expect(login.statusCode).toBe(200);
    return { userId, token: login.json().data.accessToken as string, login: login.json().data, loginId: body.loginId as string };
  }

  async function pendingIds(): Promise<string[]> {
    const res = await get("/api/v1/users?status=PENDING&limit=100", adminToken);
    expect(res.statusCode).toBe(200);
    return (res.json().data as { id: string }[]).map((item) => item.id);
  }

  // ── 가입 신청 (F-AUTH-01) ─────────────────────────────────────────────

  describe("가입 신청 `POST /users`", () => {
    it("가입하면 `PENDING` 계정이 생기고, 약관 버전·동의 시각이 저장되며 전화번호는 암호화된다", async () => {
      const body = signupBody();
      const res = await signup(body);
      expect(res.statusCode).toBe(201);
      expect(res.json().data).toEqual({ id: expect.any(String), status: "PENDING" });
      const [row] = await db.select().from(users).where(eq(users.id, res.json().data.id));
      expect(row).toMatchObject({ status: "PENDING", role: "CARE_WORKER", agencyId, termsVersion: CURRENT_TERMS_VERSION, approvedAt: null });
      expect(row!.termsAgreedAt).toBeInstanceOf(Date);
      expect(row!.phoneEnc).not.toContain(PHONE);
      expect(await cipher.decrypt("phone", row!.phoneEnc)).toBe(PHONE);
    });

    it("비밀번호가 DB에 평문으로 저장되지 않는다(argon2id 해시)", async () => {
      const body = signupBody();
      const res = await signup(body);
      const [row] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, res.json().data.id));
      expect(row!.passwordHash).not.toContain(PASSWORD);
      expect(row!.passwordHash.startsWith("$argon2id$")).toBe(true);
      const raw = await pool.query("SELECT * FROM users WHERE id = $1", [res.json().data.id]);
      expect(JSON.stringify(raw.rows[0])).not.toContain(PASSWORD);
    });

    it("`role`에 `ADMIN`을 넣으면 400으로 거부되고 계정이 생기지 않는다", async () => {
      const body = signupBody({ role: "ADMIN" });
      const res = await signup(body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_FAILED");
      expect(await db.select().from(users).where(eq(users.loginId, body.loginId as string))).toHaveLength(0);
    });

    it("초대 코드 없는 `GUARDIAN`도 400으로 거부된다", async () => {
      const res = await signup(signupBody({ role: "GUARDIAN" }));
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_FAILED");
    });

    it("규칙에 맞지 않는 비밀번호, 이메일이 아닌 로그인 ID, 동의하지 않은 약관은 400이다", async () => {
      for (const overrides of [{ password: "short1" }, { password: "onlyletters" }, { loginId: "not-email" }, { isPrivacyAgreed: false }]) {
        const res = await signup(signupBody(overrides));
        expect(res.statusCode, JSON.stringify(Object.keys(overrides))).toBe(400);
      }
    });

    it("마이그레이션이 넣은 기본 기관(#173)으로도 가입 신청이 된다", async () => {
      const res = await signup(signupBody({ agencyId: DEFAULT_AGENCY_ID }));
      expect(res.statusCode).toBe(201);
      const [row] = await db.select().from(users).where(eq(users.id, res.json().data.id));
      expect(row).toMatchObject({ status: "PENDING", agencyId: DEFAULT_AGENCY_ID });
    });

    it("없는 기관이면 400 `VALIDATION_FAILED`(`agencyId`)", async () => {
      const res = await signup(signupBody({ agencyId: randomUUID() }));
      expect(res.statusCode).toBe(400);
      expect(res.json().error.details).toEqual({ fields: [{ field: "agencyId", reason: "not_found" }] });
    });

    it("로그인 ID가 이미 있으면 409 `USER_LOGIN_ID_TAKEN`", async () => {
      const body = signupBody();
      expect((await signup(body)).statusCode).toBe(201);
      const again = await signup({ ...body, name: "다른 가상 이름" });
      expect(again.statusCode).toBe(409);
      expect(again.json().error.code).toBe("USER_LOGIN_ID_TAKEN");
      expect(await db.select().from(users).where(eq(users.loginId, body.loginId as string))).toHaveLength(1);
    });

    it("본문에 상태·승인 칸을 섞어 보내도 `PENDING`과 신청 역할 그대로 생긴다(필드 주입 방지)", async () => {
      const injectedId = randomUUID();
      const body = signupBody({
        status: "ACTIVE",
        approvedBy: randomUUID(),
        approvedAt: "2026-12-01T00:00:00+09:00",
        rejectedReason: "주입",
        mustChangePassword: true,
        passwordHash: "주입된해시",
        termsAgreedAt: "2000-01-01T00:00:00+09:00",
        id: injectedId,
      });
      const res = await signup(body);
      expect(res.statusCode).toBe(201);
      const userId = res.json().data.id as string;
      expect(userId).not.toBe(injectedId);
      const [row] = await db.select().from(users).where(eq(users.id, userId));
      expect(row).toMatchObject({ status: "PENDING", role: "CARE_WORKER", approvedBy: null, approvedAt: null, rejectedReason: null, mustChangePassword: false });
      expect(row!.passwordHash.startsWith("$argon2id$")).toBe(true);
      expect(row!.termsAgreedAt.getFullYear()).not.toBe(2000);
    });

    it("로그에 비밀번호·전화번호·이름·로그인 ID가 남지 않는다", async () => {
      const body = signupBody({ name: "로그확인용가상이름" });
      await signup(body);
      const all = logLines.join("\n");
      expect(all).not.toContain(PASSWORD);
      expect(all).not.toContain(PHONE);
      expect(all).not.toContain("로그확인용가상이름");
      expect(all).not.toContain(body.loginId as string);
    });
  });

  // ── 승인 대기 계정의 권한 (F-AUTH-01 2번) ──────────────────────────────

  describe("`PENDING` 계정", () => {
    it("로그인과 내 정보, 푸시 토큰 등록은 되지만 권한 검사(#82)를 붙인 보호 경로는 403 `AUTH_ACCOUNT_NOT_ACTIVE`", async () => {
      const { token, login } = await applyAndLogin();
      expect(login.accountStatus).toBe("PENDING");
      const me = await get("/api/v1/users/me", token);
      expect(me.statusCode).toBe(200);
      expect(me.json().data).toMatchObject({ status: "PENDING", role: "CARE_WORKER", rejectedReason: null });

      const push = await app.inject({
        method: "POST",
        url: "/api/v1/push-tokens",
        headers: { authorization: `Bearer ${token}` },
        payload: { fcmToken: `fcm-test-${randomUUID()}`, platform: "ANDROID", isNotificationEnabled: true, isEmergencyChannelEnabled: true },
      });
      expect(push.statusCode).toBe(201);

      // `GET /users/me/summary`는 `allowInactive` 없이 가드를 붙인 보호 경로입니다. 대상자 API 연결은 #90.
      const summary = await get("/api/v1/users/me/summary", token);
      expect(summary.statusCode).toBe(403);
      expect(summary.json().error.code).toBe("AUTH_ACCOUNT_NOT_ACTIVE");
    });

    it("반려된(`REJECTED`) 계정도 내 정보는 되지만 보호 경로는 403 `AUTH_ACCOUNT_NOT_ACTIVE`", async () => {
      const { userId, token } = await applyAndLogin();
      expect((await decide(userId, { decision: "REJECT", reason: "가상 사유" })).statusCode).toBe(200);
      expect((await get("/api/v1/users/me", token)).statusCode).toBe(200);
      const summary = await get("/api/v1/users/me/summary", token);
      expect(summary.statusCode).toBe(403);
      expect(summary.json().error.code).toBe("AUTH_ACCOUNT_NOT_ACTIVE");
    });
  });

  // ── 승인·반려 (F-AUTH-02) ──────────────────────────────────────────────

  describe("승인·반려 `POST /users/{userId}/approval`", () => {
    it("관리자가 아닌 계정이 부르면 403, 승인 대기 계정이 부르면 403 `AUTH_ACCOUNT_NOT_ACTIVE`", async () => {
      const { userId, token: pendingToken } = await applyAndLogin();
      const worker = await makeUser("SOCIAL_WORKER");
      const byWorker = await decide(userId, { decision: "APPROVE", role: "CARE_WORKER" }, tokenOf(worker.id, "SOCIAL_WORKER"));
      expect(byWorker.statusCode).toBe(403);
      expect(byWorker.json().error.code).toBe("AUTH_ROLE_FORBIDDEN");
      const byPending = await decide(userId, { decision: "APPROVE", role: "CARE_WORKER" }, pendingToken);
      expect(byPending.statusCode).toBe(403);
      const [row] = await db.select({ status: users.status }).from(users).where(eq(users.id, userId));
      expect(row!.status).toBe("PENDING");
    });

    it("승인하면 역할이 확정돼 `ACTIVE`가 되고 감사 로그가 남으며, 다시 승인·반려하면 409 `USER_STATUS_CONFLICT`", async () => {
      const { userId, token } = await applyAndLogin();
      const res = await decide(userId, { decision: "APPROVE", role: "SOCIAL_WORKER" });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({ id: userId, status: "ACTIVE", role: "SOCIAL_WORKER", rejectedReason: null });
      const [row] = await db.select().from(users).where(eq(users.id, userId));
      expect(row).toMatchObject({ status: "ACTIVE", role: "SOCIAL_WORKER" });
      expect(row!.approvedBy).not.toBeNull();

      const logs = await db.select().from(auditLogs).where(and(eq(auditLogs.targetId, userId), eq(auditLogs.action, "ACCOUNT_APPROVED")));
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ actorType: "USER", targetType: "USER", result: "SUCCESS", detail: { appliedRole: "CARE_WORKER", approvedRole: "SOCIAL_WORKER" } });

      const again = await decide(userId, { decision: "APPROVE", role: "SOCIAL_WORKER" });
      expect(again.statusCode).toBe(409);
      expect(again.json().error).toMatchObject({ code: "USER_STATUS_CONFLICT", details: { status: "ACTIVE" } });
      const reject = await decide(userId, { decision: "REJECT", reason: "가상 사유" });
      expect(reject.statusCode).toBe(409);
      expect(await db.select().from(auditLogs).where(eq(auditLogs.targetId, userId))).toHaveLength(1);

      // 신청 역할(CARE_WORKER)로 받은 토큰은 역할이 바뀌어 401이고, 갱신하거나 다시 로그인하면 확정 역할로 들어갑니다(#82 규칙).
      expect((await get("/api/v1/users/me", token)).statusCode).toBe(401);
      const fresh = await get("/api/v1/users/me", tokenOf(userId, "SOCIAL_WORKER"));
      expect(fresh.json().data).toMatchObject({ status: "ACTIVE", role: "SOCIAL_WORKER" });
    });

    it("반려는 사유가 필수이고, 반려하면 `REJECTED`와 감사 로그가 남는다(사유 원문은 감사 로그에 없음)", async () => {
      const { userId, token } = await applyAndLogin();
      const noReason = await decide(userId, { decision: "REJECT" });
      expect(noReason.statusCode).toBe(400);

      const reason = "소속 기관 확인이 필요합니다";
      const res = await decide(userId, { decision: "REJECT", reason });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({ status: "REJECTED", approvedAt: null, rejectedReason: reason });
      const logs = await db.select().from(auditLogs).where(and(eq(auditLogs.targetId, userId), eq(auditLogs.action, "ACCOUNT_REJECTED")));
      expect(logs).toHaveLength(1);
      expect(JSON.stringify(logs[0]!.detail)).not.toContain(reason);

      const me = await get("/api/v1/users/me", token);
      expect(me.json().data).toMatchObject({ status: "REJECTED", rejectedReason: reason });
      expect((await decide(userId, { decision: "APPROVE", role: "CARE_WORKER" })).statusCode).toBe(409);
      // 반려된 계정에는 승인 알림이 없습니다.
      expect(await db.select().from(notifications).where(eq(notifications.userId, userId))).toHaveLength(0);
    });

    it("없는 계정은 404, 다른 기관 소속 관리자는 403", async () => {
      expect((await decide(randomUUID(), { decision: "APPROVE", role: "CARE_WORKER" })).statusCode).toBe(404);
      const { userId } = await applyAndLogin();
      const otherAdmin = await makeUser("ADMIN", "ACTIVE", { agencyId: otherAgencyId });
      const res = await decide(userId, { decision: "APPROVE", role: "CARE_WORKER" }, tokenOf(otherAdmin.id, "ADMIN"));
      expect(res.statusCode).toBe(403);
    });

    it("동시에 두 번 승인하면 하나만 이기고 나머지는 409이며 감사 로그·알림은 한 번만 생긴다", async () => {
      const { userId } = await applyAndLogin();
      const results = await Promise.all([
        decide(userId, { decision: "APPROVE", role: "CARE_WORKER" }),
        decide(userId, { decision: "APPROVE", role: "CARE_WORKER" }),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(await db.select().from(auditLogs).where(eq(auditLogs.targetId, userId))).toHaveLength(1);
      expect(await db.select().from(notifications).where(eq(notifications.userId, userId))).toHaveLength(1);
    });
  });

  // ── 승인 알림 `ACCOUNT_APPROVED` (#85 함수, G-50) ────────────────────

  describe("승인 알림", () => {
    async function pushSendOf(notificationId: string) {
      const rows = await db.select().from(outboxMessages);
      return rows.filter((row) => {
        const envelope = row.envelope as { type?: string; payload?: { notificationId?: string } };
        return envelope.type === "PUSH_SEND" && envelope.payload?.notificationId === notificationId;
      });
    }

    it("푸시 토큰이 있으면 알림 행과 아웃박스 `PUSH_SEND`(일반, 보고서 큐)가 승인과 같은 트랜잭션으로 생긴다", async () => {
      const { userId } = await applyAndLogin();
      await db.insert(pushTokens).values({
        userId,
        fcmToken: `fcm-test-${randomUUID()}`,
        platform: "ANDROID",
        isNotificationEnabled: true,
        isEmergencyChannelEnabled: true,
      });
      const res = await decide(userId, { decision: "APPROVE", role: "CARE_WORKER" });
      expect(res.statusCode).toBe(200);

      const rows = await db.select().from(notifications).where(eq(notifications.userId, userId));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ type: "ACCOUNT_APPROVED", channel: "GENERAL", status: "QUEUED" });
      const outbox = await pushSendOf(rows[0]!.id);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]).toMatchObject({ queue: "REPORT" });
      expect((outbox[0]!.envelope as { payload: unknown }).payload).toEqual({ notificationId: rows[0]!.id, step: null, target: "GENERAL" });

      // 같은 트랜잭션: PostgreSQL `now()`는 트랜잭션 시작 시각이라, 같은 트랜잭션에서 쓴 행끼리만 값이 같습니다.
      const [user] = await db.select({ approvedAt: users.approvedAt }).from(users).where(eq(users.id, userId));
      expect(rows[0]!.createdAt.getTime()).toBe(user!.approvedAt!.getTime());
      expect(outbox[0]!.createdAt.getTime()).toBe(user!.approvedAt!.getTime());
    });

    it("푸시 토큰이 없으면 알림 행만 생기고 아웃박스 `PUSH_SEND`는 없다", async () => {
      const { userId } = await applyAndLogin();
      const res = await decide(userId, { decision: "APPROVE", role: "CARE_WORKER" });
      expect(res.statusCode).toBe(200);
      const rows = await db.select().from(notifications).where(eq(notifications.userId, userId));
      expect(rows).toHaveLength(1);
      expect(await pushSendOf(rows[0]!.id)).toHaveLength(0);
    });
  });

  // ── 재신청 (F-AUTH-02 4번) ─────────────────────────────────────────────

  describe("재신청 `POST /users/me/reapplication`", () => {
    const reapplyBody = (overrides: Record<string, unknown> = {}) =>
      Object.fromEntries(Object.entries(signupBody(overrides)).filter(([key]) => key !== "loginId" && key !== "password"));
    const reapply = (token: string, body: Record<string, unknown>) =>
      app.inject({ method: "POST", url: "/api/v1/users/me/reapplication", headers: { authorization: `Bearer ${token}` }, payload: body });

    it("반려된 계정이 고친 값으로 재신청하면 `PENDING`으로 돌아가 승인 대기 목록에 다시 나타난다", async () => {
      const { userId, token } = await applyAndLogin();
      expect((await decide(userId, { decision: "REJECT", reason: "가상 사유" })).statusCode).toBe(200);
      expect(await pendingIds()).not.toContain(userId);

      const res = await reapply(token, reapplyBody({ name: "고친 가상 이름", role: "SOCIAL_WORKER", agencyId: otherAgencyId, phone: "010-9999-0002" }));
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toEqual({ id: userId, status: "PENDING" });

      const [row] = await db.select().from(users).where(eq(users.id, userId));
      expect(row).toMatchObject({ status: "PENDING", name: "고친 가상 이름", role: "SOCIAL_WORKER", agencyId: otherAgencyId, rejectedReason: null });
      expect(await cipher.decrypt("phone", row!.phoneEnc)).toBe("010-9999-0002");

      const list = await get("/api/v1/users?status=PENDING&limit=100", adminToken);
      const item = (list.json().data as { id: string; appliedAt: string }[]).find((entry) => entry.id === userId);
      expect(item).toBeDefined();
      expect(new Date(item!.appliedAt).getTime()).toBe(row!.termsAgreedAt.getTime());
      expect(Object.keys(item!).sort()).toEqual(["agencyId", "appliedAt", "id", "name", "role", "status"]);

      // 다시 승인할 수 있습니다.
      expect((await decide(userId, { decision: "APPROVE", role: "SOCIAL_WORKER" })).statusCode).toBe(200);
    });

    it("반려되지 않은 계정(승인 대기·승인됨)이 부르면 409 `USER_STATUS_CONFLICT`", async () => {
      const { userId, token } = await applyAndLogin();
      const pending = await reapply(token, reapplyBody());
      expect(pending.statusCode).toBe(409);
      expect(pending.json().error).toMatchObject({ code: "USER_STATUS_CONFLICT", details: { status: "PENDING" } });
      await decide(userId, { decision: "APPROVE", role: "CARE_WORKER" });
      const active = await reapply(token, reapplyBody());
      expect(active.statusCode).toBe(409);
    });

    it("재신청 본문에 상태·로그인 ID·비밀번호를 섞어 보내도 바뀌지 않는다(필드 주입 방지)", async () => {
      const { userId, token, loginId } = await applyAndLogin();
      await decide(userId, { decision: "REJECT", reason: "가상 사유" });
      const [before] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, userId));
      const res = await reapply(token, {
        ...reapplyBody(),
        status: "ACTIVE",
        loginId: `other-${randomUUID()}@example.test`,
        password: "changedPass999",
        approvedBy: randomUUID(),
        approvedAt: "2026-12-01T00:00:00+09:00",
      });
      expect(res.statusCode).toBe(200);
      const [row] = await db.select().from(users).where(eq(users.id, userId));
      expect(row).toMatchObject({ status: "PENDING", loginId, approvedBy: null, approvedAt: null });
      expect(row!.passwordHash).toBe(before!.passwordHash);
      // 옛 비밀번호로 그대로 로그인됩니다.
      const login = await app.inject({ method: "POST", url: "/api/v1/auth/sessions", payload: { loginId, password: PASSWORD, clientType: "CARE_APP" } });
      expect(login.statusCode).toBe(200);
    });

    it("재신청에서도 역할 `ADMIN`은 400이다", async () => {
      const { userId, token } = await applyAndLogin();
      await decide(userId, { decision: "REJECT", reason: "가상 사유" });
      const res = await reapply(token, reapplyBody({ role: "ADMIN" }));
      expect(res.statusCode).toBe(400);
      const [row] = await db.select({ status: users.status, role: users.role }).from(users).where(eq(users.id, userId));
      expect(row).toEqual({ status: "REJECTED", role: "CARE_WORKER" });
    });
  });

  // ── 기관 목록 `GET /agencies` ─────────────────────────────────────────

  describe("`GET /agencies`", () => {
    // 한글 이름의 정렬 순서는 DB 콜레이션에 따라 달라서, 기대 순서도 같은 DB에서 같은 정렬(이름, ID)로 구합니다.
    const orderedAgencyIds = async () =>
      (await db.select({ id: agencies.id }).from(agencies).orderBy(asc(agencies.name), asc(agencies.id))).map((r) => r.id);

    it("인증 없이 부르면 기관의 ID와 이름만 오고 대표 이메일·전화는 없다", async () => {
      const res = await get("/api/v1/agencies");
      expect(res.statusCode).toBe(200);
      const items = res.json().data as Record<string, unknown>[];
      expect(items.map((item) => item.id)).toEqual(await orderedAgencyIds());
      expect(items.map((item) => item.id).sort()).toEqual([agencyId, otherAgencyId, DEFAULT_AGENCY_ID].sort());
      for (const item of items) {
        expect(Object.keys(item).sort()).toEqual(["id", "name"]);
      }
      expect(res.body).not.toContain("example.test");
      expect(res.body).not.toContain("02-000-000");
    });

    it("관리자 토큰이면 전체 항목을 준다", async () => {
      const res = await get("/api/v1/agencies", adminToken);
      expect(res.statusCode).toBe(200);
      expect((res.json().data as { id: string }[]).find((item) => item.id === agencyId)).toEqual({
        id: agencyId,
        sido: "서울특별시",
        sigungu: "종로구",
        name: "가 테스트 기관",
        reportEmail: "agency@example.test",
        phone: "02-000-0000",
      });
    });

    it("관리자가 아닌 토큰(승인 대기 포함)은 ID와 이름만, 틀린 토큰은 401", async () => {
      const { token } = await applyAndLogin();
      const pending = await get("/api/v1/agencies", token);
      expect(pending.statusCode).toBe(200);
      expect(Object.keys(pending.json().data[0]).sort()).toEqual(["id", "name"]);
      expect((await get("/api/v1/agencies", "not-a-token")).statusCode).toBe(401);
    });

    it("커서로 나눠 받는다", async () => {
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 3; page++) {
        const res = await get(`/api/v1/agencies?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        expect(res.json().data).toHaveLength(1);
        seen.push(res.json().data[0].id as string);
        cursor = res.json().meta.nextCursor as string | null;
        expect(cursor).toEqual(page < 2 ? expect.any(String) : null);
      }
      expect(seen).toEqual(await orderedAgencyIds());
    });
  });
});
