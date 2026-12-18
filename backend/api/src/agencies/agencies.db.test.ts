import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { buildApp } from "../app.js";

// 이슈 #173 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 값은 모두 가상입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const BODY = { sido: "서울특별시", sigungu: "가상구", name: "가상 새 기관", reportEmail: "new@example.test", phone: "02-000-0002" };

const { auditLogs, users } = schema;
type Role = (typeof users.$inferInsert)["role"];

describe.skipIf(!TEST_DB_URL)("기관 등록·수정 (#173)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let db: ReturnType<typeof drizzle<typeof schema>>;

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
    const logger = createLogger({ service: "test", level: "error", write: () => undefined });
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      auth: { db, config, jwtSecret: SECRET, webOrigins: [], secureCookie: true, logger },
      agencies: { db, jwtSecret: SECRET },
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

  async function tokenFor(role: Role, status: (typeof users.$inferInsert)["status"] = "ACTIVE") {
    const [row] = await db
      .insert(users)
      .values({ loginId: `u-${randomUUID()}`, passwordHash: "argon2id$test", name: "가상 사용자", phoneEnc: "x", role, status, termsVersion: "v1", termsAgreedAt: new Date() })
      .returning();
    return issueAccessToken({ userId: row!.id, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;
  }

  const call = async (method: "GET" | "POST" | "PATCH", url: string, token?: string, payload?: object) => {
    const res = await app.inject({ method, url: `/api/v1${url}`, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { status: res.statusCode, body: res.json() };
  };

  it("관리자가 등록·수정하면 목록에 반영된다(가입·대상자 화면이 읽는 `GET /agencies`)", async () => {
    const admin = await tokenFor("ADMIN");
    const created = await call("POST", "/agencies", admin, BODY);
    expect(created.status).toBe(201);
    expect(created.body.data).toEqual({ id: expect.any(String), ...BODY });
    const id = created.body.data.id as string;

    const updated = await call("PATCH", `/agencies/${id}`, admin, { name: "가상 고친 기관" });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toEqual({ id, ...BODY, name: "가상 고친 기관" });

    expect((await call("GET", "/agencies", admin)).body.data).toContainEqual({ id, ...BODY, name: "가상 고친 기관" });
    expect((await call("GET", "/agencies")).body.data).toContainEqual({ id, name: "가상 고친 기관" });
  });

  it("기관 정보를 실제로 바꾸면 바뀐 항목 이름만 감사 로그에 남기고, 값이 그대로인 요청은 남기지 않는다 (#896)", async () => {
    const admin = await tokenFor("ADMIN");
    const id = (await call("POST", "/agencies", admin, BODY)).body.data.id as string;
    const auditsOf = () => db.select().from(auditLogs).where(eq(auditLogs.action, "ADMIN_AGENCY_UPDATED"));
    const before = (await auditsOf()).length;

    expect((await call("PATCH", `/agencies/${id}`, admin, { reportEmail: "other@example.test", phone: BODY.phone, name: "가상 이름 바꿈" })).status).toBe(200);
    const created = (await auditsOf()).slice(before);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ actorType: "USER", targetType: "SETTINGS", targetId: null, result: "SUCCESS", detail: { agencyId: id, changedFields: ["name", "reportEmail"] } });
    // 바꾸기 전후의 값은 로그에 없다.
    expect(JSON.stringify(created[0]?.detail)).not.toContain("example.test");

    // 같은 값으로 다시 보내면 기록하지 않는다.
    expect((await call("PATCH", `/agencies/${id}`, admin, { reportEmail: "other@example.test" })).status).toBe(200);
    expect((await auditsOf()).slice(before)).toHaveLength(1);
  });

  it("관리자가 아닌 계정은 403, 토큰이 없으면 401", async () => {
    const id = randomUUID();
    for (const [role, status] of [["CARE_WORKER", "ACTIVE"], ["SOCIAL_WORKER", "ACTIVE"], ["GUARDIAN", "ACTIVE"], ["ADMIN", "PENDING"]] as const) {
      const token = await tokenFor(role, status);
      expect((await call("POST", "/agencies", token, BODY)).status, `${role} ${status}`).toBe(403);
      expect((await call("PATCH", `/agencies/${id}`, token, { name: "x" })).status, `${role} ${status}`).toBe(403);
    }
    expect((await call("POST", "/agencies", undefined, BODY)).status).toBe(401);
    expect((await call("PATCH", `/agencies/${id}`, undefined, { name: "x" })).status).toBe(401);
  });

  it("잘못된 본문은 400, 없는 기관 수정은 404", async () => {
    const admin = await tokenFor("ADMIN");
    for (const payload of [{ ...BODY, reportEmail: "not-email" }, { ...BODY, name: " " }, {}]) {
      const res = await call("POST", "/agencies", admin, payload);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
    expect((await call("PATCH", `/agencies/${randomUUID()}`, admin, {})).status).toBe(400);
    expect((await call("PATCH", `/agencies/${randomUUID()}`, admin, { name: "가상" })).status).toBe(404);
  });
});
