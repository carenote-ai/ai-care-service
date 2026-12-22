import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig, verifyPassword } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox } from "@ai-care/shared/queue";
import { createMemoryRedisHub } from "@ai-care/shared/realtime";
import { buildApp } from "../app.js";

// 이슈 #163(관리자의 계정 관리 — 서버)의 `PATCH /users/{userId}`와 `GET /users`의 전화번호를 실제 PostgreSQL로 확인합니다(`TEST_DB_URL`이 있을 때만 돕니다).
// 이름·전화번호·비밀번호는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const { agencies, auditLogs, recipientAssignments, recipients, refreshTokens, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type Status = (typeof users.$inferInsert)["status"];
const PHONE = "010-9999-0002";

describe.skipIf(!TEST_DB_URL)("관리자의 계정 관리 (#163)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  let adminId: string;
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
    pool.on("error", () => {});
    await migrateUp(pool);
    db = drizzle(pool, { schema });
    const [a] = await db
      .insert(agencies)
      .values([{ sido: "서울특별시", sigungu: "종로구", name: "가 테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" }])
      .returning();
    agencyId = a!.id;
    const logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });
    const outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger });
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      auth: { db, config, jwtSecret: SECRET, webOrigins: [], secureCookie: true, logger },
      signup: {
        db,
        cipher,
        outbox,
        logger,
        jwtSecret: SECRET,
        rateLimit: { redis: createMemoryRedisHub().client(), perMin: Number.MAX_SAFE_INTEGER, redisTimeoutSec: 1 },
      },
    });
    adminId = (await makeUser("ADMIN", "ACTIVE", { agencyId: null })).id;
    adminToken = tokenOf(adminId, "ADMIN");
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  const tokenOf = (userId: string, role: Role) =>
    issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role, status: Status = "ACTIVE", overrides: Partial<typeof users.$inferInsert> = {}) {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}@example.test`,
        passwordHash: "argon2id$test",
        name: `가상${role}`,
        phoneEnc: await cipher.encrypt("phone", PHONE),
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

  const patch = (userId: string, body: Record<string, unknown>, token = adminToken) =>
    app.inject({ method: "PATCH", url: `/api/v1/users/${userId}`, headers: { authorization: `Bearer ${token}` }, payload: body });
  const list = (query = "", token = adminToken) =>
    app.inject({ method: "GET", url: `/api/v1/users${query}`, headers: { authorization: `Bearer ${token}` } });
  const auditOf = (action: string, targetId: string) =>
    db.select().from(auditLogs).where(and(eq(auditLogs.action, action), eq(auditLogs.targetId, targetId)));
  async function addRefreshToken(userId: string) {
    await db.insert(refreshTokens).values({ userId, tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 86_400_000) });
  }
  const activeTokens = (userId: string) =>
    db.select().from(refreshTokens).where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));

  it("초기화하면 임시 비밀번호를 응답에 한 번 주고, 해시만 저장하고, 갱신 토큰을 폐기하고, 감사 로그에는 비밀번호가 없다", async () => {
    const worker = await makeUser("CARE_WORKER");
    await addRefreshToken(worker.id);
    const res = await patch(worker.id, { action: "RESET_PASSWORD" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const data = res.json().data;
    expect(data).toMatchObject({ id: worker.id, status: "ACTIVE", mustChangePassword: true });
    expect(data.temporaryPassword).toMatch(/^(?=.*[A-Za-z])(?=.*\d).{8,}$/);

    const [row] = await db.select().from(users).where(eq(users.id, worker.id));
    expect(row?.mustChangePassword).toBe(true);
    expect(await verifyPassword(data.temporaryPassword, row!.passwordHash)).toBe(true);
    expect(await activeTokens(worker.id)).toHaveLength(0);

    const logs = await auditOf("PASSWORD_RESET", worker.id);
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs[0])).not.toContain(data.temporaryPassword);
    expect(logLines.join("\n")).not.toContain(data.temporaryPassword);
    // 다시 조회해도 임시 비밀번호는 없다.
    const again = (await list()).json().data.find((u: { id: string }) => u.id === worker.id);
    expect(again.temporaryPassword).toBeUndefined();
    expect(JSON.stringify(again)).not.toContain(data.temporaryPassword);
  });

  it("정지하면 SUSPENDED, 갱신 토큰 폐기, 감사 로그. 해제하면 ACTIVE. 같은 동작을 또 하면 409", async () => {
    const worker = await makeUser("CARE_WORKER");
    await addRefreshToken(worker.id);
    const res = await patch(worker.id, { action: "SUSPEND" });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ status: "SUSPENDED", temporaryPassword: null });
    expect(await activeTokens(worker.id)).toHaveLength(0);
    expect(await auditOf("ACCOUNT_SUSPENDED", worker.id)).toHaveLength(1);
    // 정지된 계정의 접근 토큰은 다음 요청부터 거부된다.
    const denied = await app.inject({ method: "GET", url: "/api/v1/users/me/summary", headers: { authorization: `Bearer ${tokenOf(worker.id, "CARE_WORKER")}` } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe("AUTH_ACCOUNT_NOT_ACTIVE");

    expect((await patch(worker.id, { action: "SUSPEND" })).statusCode).toBe(409);
    const resumed = await patch(worker.id, { action: "RESUME" });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json().data.status).toBe("ACTIVE");
    expect(await auditOf("ACCOUNT_RESUMED", worker.id)).toHaveLength(1);
    expect((await patch(worker.id, { action: "RESUME" })).json().error.code).toBe("USER_STATUS_CONFLICT");
  });

  it("1·2차로 배정된 계정을 정지하면 409 USER_HAS_ALERT_ASSIGNMENT이고 상태는 그대로다", async () => {
    const worker = await makeUser("CARE_WORKER");
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: `R-${randomUUID()}`,
        name: "가명대상자",
        birthDate: "1940-01-01",
        gender: "F",
        addressRegion: "테스트동",
        addressDetailEnc: "test-only",
        agencyId,
        careGroup: "GENERAL",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: "test-only",
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .returning();
    await db.insert(recipientAssignments).values({ recipientId: recipient!.id, userId: worker.id, alertPriority: 1 });
    const res = await patch(worker.id, { action: "SUSPEND" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("USER_HAS_ALERT_ASSIGNMENT");
    const [row] = await db.select().from(users).where(eq(users.id, worker.id));
    expect(row?.status).toBe("ACTIVE");
    expect(await auditOf("ACCOUNT_SUSPENDED", worker.id)).toHaveLength(0);
  });

  it("관리자 아닌 사용자 403, 없는 계정 404, 자기 자신 정지·초기화 409, 정지된 계정 초기화 409", async () => {
    const worker = await makeUser("CARE_WORKER");
    expect((await patch(worker.id, { action: "SUSPEND" }, tokenOf(worker.id, "CARE_WORKER"))).statusCode).toBe(403);
    expect((await patch(randomUUID(), { action: "SUSPEND" })).statusCode).toBe(404);
    expect((await patch(adminId, { action: "SUSPEND" })).statusCode).toBe(409);
    expect((await patch(adminId, { action: "RESET_PASSWORD" })).statusCode).toBe(409);
    const suspended = await makeUser("CARE_WORKER", "SUSPENDED");
    expect((await patch(suspended.id, { action: "RESET_PASSWORD" })).statusCode).toBe(409);
    expect((await patch(worker.id, { action: "DELETE" })).statusCode).toBe(400);
  });

  it("GET /users는 담당자·보호자의 전화번호를 복호화해 싣고 관리자는 null, 승인 대기 요청에는 싣지 않는다", async () => {
    const worker = await makeUser("CARE_WORKER");
    const items = (await list("?limit=100")).json().data as { id: string; role: string; phone?: string | null }[];
    expect(items.find((u) => u.id === worker.id)?.phone).toBe(PHONE);
    expect(items.find((u) => u.id === adminId)?.phone).toBeNull();
    expect(JSON.stringify(items)).not.toContain("passwordHash");
    const pending = await makeUser("CARE_WORKER", "PENDING");
    const pendingItems = (await list("?status=PENDING")).json().data as { id: string; phone?: string }[];
    expect(pendingItems.find((u) => u.id === pending.id)).toBeDefined();
    expect(pendingItems.every((u) => u.phone === undefined)).toBe(true);
  });
});
