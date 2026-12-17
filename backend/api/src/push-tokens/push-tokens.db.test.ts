import { randomBytes, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { loadLongInactiveUserIds } from "@ai-care/shared/recipients";
import { migrateUp, schema } from "@ai-care/shared/db";
import { buildApp } from "../app.js";

// 이슈 #97 중간발표 범위의 완료 조건을 실제 PostgreSQL로 확인합니다(`TEST_DB_URL`이 있을 때만 돕니다).
// 토큰·사람은 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const { agencies, pushTokens, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type Status = (typeof users.$inferInsert)["status"];

describe.skipIf(!TEST_DB_URL)("푸시 토큰 등록 (#97)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  const lines: string[] = [];
  const logger = createLogger({ service: "test", level: "debug", write: (line) => void lines.push(line) });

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
    app = await buildApp({ logger, checkDatabase: async () => undefined, pushTokens: { db, jwtSecret: SECRET } });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  async function makeUser(role: Role, status: Status = "ACTIVE") {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: `가상${role}`,
        phoneEnc: "test-only",
        role,
        status,
        agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    return row!;
  }
  type User = Awaited<ReturnType<typeof makeUser>>;
  const loginOf = (user: User) => issueAccessToken({ userId: user.id, role: user.role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;
  const tokenValue = () => `fcm-test-${randomUUID()}`;
  const post = (user: User | null, body: unknown) =>
    app.inject({
      method: "POST",
      url: "/api/v1/push-tokens",
      headers: user ? { authorization: `Bearer ${loginOf(user)}` } : {},
      payload: body as object,
    });
  const body = (fcmToken: string, extra: Record<string, unknown> = {}) => ({
    fcmToken,
    platform: "ANDROID",
    isNotificationEnabled: true,
    isEmergencyChannelEnabled: true,
    ...extra,
  });

  it("등록하면 201과 pushTokenId를 주고 그 사용자의 행이 생긴다", async () => {
    const user = await makeUser("CARE_WORKER");
    const fcm = tokenValue();
    const res = await post(user, body(fcm));
    expect(res.statusCode).toBe(201);
    const id = res.json().data.pushTokenId as string;
    const rows = await db.select().from(pushTokens).where(eq(pushTokens.fcmToken, fcm));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, userId: user.id, platform: "ANDROID", isNotificationEnabled: true, isEmergencyChannelEnabled: true });
    expect(rows[0]!.settingsReportedAt).not.toBeNull();
    expect(JSON.stringify(res.json())).not.toContain(fcm);
  });

  it("같은 fcmToken으로 두 번 등록하면 행이 1개이고 같은 id를 주며 설정이 새 값으로 바뀐다", async () => {
    const user = await makeUser("GUARDIAN");
    const fcm = tokenValue();
    const first = await post(user, body(fcm));
    const second = await post(user, body(fcm, { isEmergencyChannelEnabled: false }));
    expect(second.statusCode).toBe(201);
    expect(second.json().data.pushTokenId).toBe(first.json().data.pushTokenId);
    const rows = await db.select().from(pushTokens).where(eq(pushTokens.fcmToken, fcm));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.isEmergencyChannelEnabled).toBe(false);
  });

  it("같은 fcmToken을 동시에 등록해도 행은 1개다", async () => {
    const user = await makeUser("CARE_WORKER");
    const fcm = tokenValue();
    const results = await Promise.all([post(user, body(fcm)), post(user, body(fcm)), post(user, body(fcm))]);
    expect(results.map((r) => r.statusCode)).toEqual([201, 201, 201]);
    expect(await db.select().from(pushTokens).where(eq(pushTokens.fcmToken, fcm))).toHaveLength(1);
  });

  it("다른 계정이 같은 fcmToken으로 등록하면 그 행의 user_id가 바뀐다", async () => {
    const a = await makeUser("CARE_WORKER");
    const b = await makeUser("SOCIAL_WORKER");
    const fcm = tokenValue();
    const first = await post(a, body(fcm));
    const second = await post(b, body(fcm));
    expect(second.json().data.pushTokenId).toBe(first.json().data.pushTokenId);
    const rows = await db.select().from(pushTokens).where(eq(pushTokens.fcmToken, fcm));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.userId).toBe(b.id);
  });

  it("승인 대기 계정도 등록할 수 있다", async () => {
    const pending = await makeUser("CARE_WORKER", "PENDING");
    expect((await post(pending, body(tokenValue()))).statusCode).toBe(201);
  });

  it("정지 계정, 관리자, 로그인 없는 요청은 등록할 수 없다", async () => {
    const suspended = await makeUser("CARE_WORKER", "SUSPENDED");
    const admin = await makeUser("ADMIN");
    expect((await post(suspended, body(tokenValue()))).statusCode).toBe(403);
    expect((await post(admin, body(tokenValue()))).statusCode).toBe(403);
    expect((await post(null, body(tokenValue()))).statusCode).toBe(401);
  });

  it("형식이 틀린 요청은 400이고 행이 생기지 않는다", async () => {
    const user = await makeUser("CARE_WORKER");
    const fcm = tokenValue();
    expect((await post(user, body(fcm, { platform: "WEB" }))).statusCode).toBe(400);
    expect((await post(user, { fcmToken: fcm })).statusCode).toBe(400);
    expect(await db.select().from(pushTokens).where(eq(pushTokens.fcmToken, fcm))).toHaveLength(0);
  });

  it("로그와 오류 응답에 토큰 값이 없다", async () => {
    const user = await makeUser("CARE_WORKER");
    const fcm = tokenValue();
    lines.length = 0;
    const ok = await post(user, body(fcm));
    const bad = await post(user, body(fcm, { platform: "WEB" }));
    const unauth = await post(null, body(fcm));
    expect(bad.statusCode).toBe(400);
    for (const text of [...lines, ok.body, bad.body, unauth.body]) {
      expect(text).not.toContain(fcm);
    }
  });

  const report = (user: User, id: string, payload: unknown) =>
    app.inject({ method: "PATCH", url: `/api/v1/push-tokens/${id}`, headers: { authorization: `Bearer ${loginOf(user)}` }, payload: payload as object });
  const remove = (user: User, id: string) =>
    app.inject({ method: "DELETE", url: `/api/v1/push-tokens/${id}`, headers: { authorization: `Bearer ${loginOf(user)}` } });
  const off = { isNotificationEnabled: false, isEmergencyChannelEnabled: false };

  it("알림을 끈 상태를 보고하면 그 행의 설정 값이 꺼짐으로 바뀐다", async () => {
    const user = await makeUser("CARE_WORKER");
    const id = (await post(user, body(tokenValue()))).json().data.pushTokenId as string;
    const res = await report(user, id, off);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ pushTokenId: id });
    const [row] = await db.select().from(pushTokens).where(eq(pushTokens.id, id));
    expect(row).toMatchObject(off);
  });

  it("남의 토큰은 보고도 삭제도 404이고 바뀌지 않는다", async () => {
    const owner = await makeUser("CARE_WORKER");
    const other = await makeUser("SOCIAL_WORKER");
    const id = (await post(owner, body(tokenValue()))).json().data.pushTokenId as string;
    expect((await report(other, id, off)).statusCode).toBe(404);
    expect((await remove(other, id)).statusCode).toBe(404);
    const [row] = await db.select().from(pushTokens).where(eq(pushTokens.id, id));
    expect(row).toMatchObject({ userId: owner.id, isNotificationEnabled: true });
  });

  it("본인 토큰을 지우면 행이 없어지고, 다시 지우면 404다", async () => {
    const user = await makeUser("GUARDIAN");
    const id = (await post(user, body(tokenValue()))).json().data.pushTokenId as string;
    expect((await remove(user, id)).statusCode).toBe(200);
    expect(await db.select().from(pushTokens).where(eq(pushTokens.id, id))).toHaveLength(0);
    expect((await remove(user, id)).statusCode).toBe(404);
  });

  it("마지막 접속이 7일을 넘었거나 없는 사람만 오래 접속하지 않음이다", async () => {
    const [recent, old, never] = [await makeUser("CARE_WORKER"), await makeUser("CARE_WORKER"), await makeUser("CARE_WORKER")];
    await db.update(users).set({ lastSeenAt: sql`now() - interval '6 days'` }).where(eq(users.id, recent.id));
    await db.update(users).set({ lastSeenAt: sql`now() - interval '8 days'` }).where(eq(users.id, old.id));
    const result = await loadLongInactiveUserIds(db, [recent.id, old.id, never.id], config.auth.inactive_warn_day);
    expect(result).toEqual(new Set([old.id, never.id]));
  });
});
