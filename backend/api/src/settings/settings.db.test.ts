import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DetectionSettingsResponse } from "@ai-care/contracts";
import { createLogger, issueAccessToken, loadAppliedConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { buildApp } from "../app.js";
import { detectionSettingsOf } from "./settings.service.js";

// 이슈 #198(설정값 조회)의 완료 조건을 실제 PostgreSQL로 확인합니다(`TEST_DB_URL`이 있을 때만 돕니다). 계정은 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const SECRET = randomBytes(24).toString("hex");
const { auditLogs, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type Status = (typeof users.$inferInsert)["status"];

const URL_PATH = "/api/v1/settings/detection";

describe.skipIf(!TEST_DB_URL)("설정값 조회 GET /settings/detection (#198)", () => {
  // 시연 프로필로 띄워, 파일의 `profile`이 아니라 서버에 적용된 프로필이 나오는지 봅니다.
  const applied = loadAppliedConfig({ profile: "demo" });
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let adminId: string;
  let adminToken: string;
  const logLines: string[] = [];

  const tokenOf = (userId: string, role: Role) =>
    issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: applied.config.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role, status: Status = "ACTIVE") {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}@example.test`,
        passwordHash: "argon2id$test",
        name: `가상${role}`,
        phoneEnc: "test-only",
        role,
        status,
        agencyId: null,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    return row!;
  }

  const call = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", token?: string) =>
    app.inject({ method, url: URL_PATH, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(method === "GET" ? {} : { payload: {} }) });

  const settingsViews = () => db.select().from(auditLogs).where(eq(auditLogs.action, "ADMIN_SETTINGS_VIEWED"));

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
    const logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      settings: { db, jwtSecret: SECRET, applied },
    });
    const adminUser = await makeUser("ADMIN");
    adminId = adminUser.id;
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

  it("관리자는 적용된 프로필 이름과 그 프로필의 값을 받는다", async () => {
    const res = await call("GET", adminToken);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json();
    expect(typeof body.meta.traceId).toBe("string");
    expect(DetectionSettingsResponse.safeParse(body.data).success).toBe(true);
    expect(body.data).toEqual(detectionSettingsOf(applied));
    expect(body.data.profile).toBe("demo");
    const values = new Map((body.data.items as { key: string; value: unknown }[]).map((item) => [item.key, item.value]));
    expect(values.get("alert.read_timeout_sec")).toBe(applied.config.alert.read_timeout_sec);
    expect(Object.keys(body.data).sort()).toEqual(["items", "profile"]);
  });

  it("조회가 감사 로그에 남는다(누가, 동작, 대상 종류, 추적 ID). 값은 남기지 않는다", async () => {
    const before = (await settingsViews()).length;
    const res = await call("GET", adminToken);
    expect(res.statusCode).toBe(200);
    const rows = await settingsViews();
    expect(rows.length).toBe(before + 1);
    const row = rows.find((r) => r.traceId === res.json().meta.traceId);
    expect(row).toMatchObject({ actorType: "USER", actorId: adminId, action: "ADMIN_SETTINGS_VIEWED", targetType: "SETTINGS", targetId: null, result: "SUCCESS" });
    expect(row?.detail).toEqual({ profile: "demo", itemCount: res.json().data.items.length });
  });

  it.each(["CARE_WORKER", "SOCIAL_WORKER", "GUARDIAN"] as const)("%s 계정은 403 AUTH_ROLE_FORBIDDEN이고 값도 감사 로그도 없다", async (role) => {
    const user = await makeUser(role);
    const before = (await settingsViews()).length;
    const res = await call("GET", tokenOf(user.id, role));
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("AUTH_ROLE_FORBIDDEN");
    expect(res.body).not.toContain("read_timeout_sec");
    expect((await settingsViews()).length).toBe(before);
  });

  it("토큰이 없으면 401이다", async () => {
    const res = await call("GET");
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("AUTH_TOKEN_INVALID");
  });

  it("승인 대기 관리자 계정은 403 AUTH_ACCOUNT_NOT_ACTIVE이다", async () => {
    const pending = await makeUser("ADMIN", "PENDING");
    const res = await call("GET", tokenOf(pending.id, "ADMIN"));
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("AUTH_ACCOUNT_NOT_ACTIVE");
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"] as const)("수정 API가 없다: %s는 404", async (method) => {
    const res = await call(method, adminToken);
    expect(res.statusCode).toBe(404);
  });

  it("`/settings/detection`에 등록된 메서드는 GET(과 HEAD)뿐이다", () => {
    // 이 경로만 봅니다. `/settings` 아래에 다른 기능의 경로가 생겨도(#417) 이 시험은 그대로입니다.
    const url = "/api/v1/settings/detection";
    expect(app.hasRoute({ method: "GET", url })).toBe(true);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      expect(app.hasRoute({ method, url })).toBe(false);
    }
  });

  it("설정에 계약 밖의 값 형식이 있으면 요청 때가 아니라 경로를 등록할 때(기동) 실패한다", async () => {
    const broken = { profile: applied.profile, config: { ...applied.config, alert: { ...applied.config.alert, read_timeout_sec: { nested: 1 } } } };
    const logger = createLogger({ service: "test", level: "debug", write: () => undefined });
    await expect(
      buildApp({ logger, checkDatabase: async () => undefined, settings: { db, jwtSecret: SECRET, applied: broken as unknown as typeof applied } }),
    ).rejects.toThrow();
  });

  it("로그에 설정값이나 토큰이 찍히지 않는다", async () => {
    await call("GET", adminToken);
    const text = logLines.join("\n");
    expect(text).not.toContain(adminToken);
    expect(text).not.toContain("read_timeout_sec");
  });
});
