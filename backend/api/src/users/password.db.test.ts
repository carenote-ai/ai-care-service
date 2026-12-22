import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCipher, createLogger, hashPassword, hashRefreshToken, issueAccessToken, loadConfig, verifyPassword } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox } from "@ai-care/shared/queue";
import { createMemoryRedisHub } from "@ai-care/shared/realtime";
import { buildApp } from "../app.js";

// 이슈 #163(`CM-011`의 서버)의 `PATCH /users/me` 비밀번호 변경을 실제 PostgreSQL로 확인합니다(`TEST_DB_URL`이 있을 때만 돕니다).
// 이름·전화번호·비밀번호는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const { agencies, refreshTokens, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type Status = (typeof users.$inferInsert)["status"];
const PHONE = "010-9999-0002";

describe.skipIf(!TEST_DB_URL)("내 비밀번호 변경 (#163)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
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

  const OLD = "TempPass123";
  const NEW = "NewPass4567";
  const change = (userId: string, body: Record<string, unknown>) =>
    app.inject({ method: "PATCH", url: "/api/v1/users/me", headers: { authorization: `Bearer ${tokenOf(userId, "CARE_WORKER")}` }, payload: body });
  async function tempUser() {
    return makeUser("CARE_WORKER", "ACTIVE", { passwordHash: await hashPassword(OLD), mustChangePassword: true });
  }

  it("바꾸면 임시 상태가 풀리고 새 비밀번호만 맞으며, 이 기기의 세션은 남고 다른 기기의 갱신 토큰은 폐기된다", async () => {
    const user = await tempUser();
    await db.insert(refreshTokens).values([
      { userId: user.id, tokenHash: hashRefreshToken("mine"), expiresAt: new Date(Date.now() + 86_400_000) },
      { userId: user.id, tokenHash: hashRefreshToken("other"), expiresAt: new Date(Date.now() + 86_400_000) },
    ]);
    const res = await change(user.id, { currentPassword: OLD, newPassword: NEW, refreshToken: "mine" });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ mustChangePassword: false });
    const [row] = await db.select().from(users).where(eq(users.id, user.id));
    expect(row?.mustChangePassword).toBe(false);
    expect(await verifyPassword(NEW, row!.passwordHash)).toBe(true);
    expect(await verifyPassword(OLD, row!.passwordHash)).toBe(false);
    const alive = await db.select().from(refreshTokens).where(and(eq(refreshTokens.userId, user.id), isNull(refreshTokens.revokedAt)));
    expect(alive.map((t) => t.tokenHash)).toEqual([hashRefreshToken("mine")]);
    expect(logLines.join("\n")).not.toContain(NEW);
  });

  it("갱신 토큰을 알리지 않으면 모두 폐기한다", async () => {
    const user = await tempUser();
    await db.insert(refreshTokens).values({ userId: user.id, tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 86_400_000) });
    expect((await change(user.id, { currentPassword: OLD, newPassword: NEW })).statusCode).toBe(200);
    expect(await db.select().from(refreshTokens).where(and(eq(refreshTokens.userId, user.id), isNull(refreshTokens.revokedAt)))).toHaveLength(0);
  });

  it("지금 비밀번호가 틀리면 401, 같은 값이면 400, 규칙을 어기면 400이고 아무것도 바뀌지 않는다", async () => {
    const user = await tempUser();
    expect((await change(user.id, { currentPassword: "WrongPass123", newPassword: NEW })).statusCode).toBe(401);
    const same = await change(user.id, { currentPassword: OLD, newPassword: OLD });
    expect(same.statusCode).toBe(400);
    expect(same.json().error.code).toBe("VALIDATION_FAILED");
    expect((await change(user.id, { currentPassword: OLD, newPassword: "short1" })).statusCode).toBe(400);
    expect((await change(user.id, { newPassword: NEW })).statusCode).toBe(400);
    const [row] = await db.select().from(users).where(eq(users.id, user.id));
    expect(row?.mustChangePassword).toBe(true);
    expect(await verifyPassword(OLD, row!.passwordHash)).toBe(true);
  });
});
