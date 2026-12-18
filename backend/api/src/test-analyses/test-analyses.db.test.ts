import { randomBytes, randomUUID } from "node:crypto";
import { TestAnalysisResponse } from "@ai-care/contracts";
import { createLogger, issueAccessToken, loadAppliedConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";

// 이슈 #195(검증용 영상 분석)의 완료 조건을 실제 PostgreSQL로 확인합니다(`TEST_DB_URL`이 있을 때만 돕니다). 계정·좌표는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const SECRET = randomBytes(24).toString("hex");
const { users, incidents } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];

const URL_PATH = "/api/v1/test-analyses";
const lm = Array.from({ length: 33 }, () => [0.5, 0.5, 0, 0.9]);
const body = { answer: "DAILY", imageWidth: 640, imageHeight: 480, frames: [{ t: 0, lm }, { t: 100, lm }] };

describe.skipIf(!TEST_DB_URL)("검증용 영상 분석 POST /test-analyses (#195)", () => {
  const applied = loadAppliedConfig({ profile: "operation" });
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  const tokens = new Map<Role, string>();
  const logLines: string[] = [];

  async function makeUser(role: Role) {
    const [row] = await db
      .insert(users)
      .values({ loginId: `u-${randomUUID()}@example.test`, passwordHash: "argon2id$test", name: `가상${role}`, phoneEnc: "test-only", role, status: "ACTIVE", agencyId: null, termsVersion: "v1", termsAgreedAt: new Date() })
      .returning();
    return row!;
  }

  const post = (token: string | undefined, payload: unknown = body) =>
    app.inject({ method: "POST", url: URL_PATH, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: payload as object });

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
    const logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });
    app = await buildApp({ logger, checkDatabase: async () => undefined, testAnalyses: { db, jwtSecret: SECRET, applied } });
    for (const role of ["ADMIN", "SOCIAL_WORKER", "CARE_WORKER"] as Role[]) {
      const user = await makeUser(role);
      tokens.set(role, issueAccessToken({ userId: user.id, role }, { secret: SECRET, ttlMin: applied.config.auth.access_token_ttl_min }).token);
    }
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  it("관리자는 판정 결과를 받는다(계약 형식, 저장 방지 헤더)", async () => {
    const res = await post(tokens.get("ADMIN"));
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const data = res.json().data;
    expect(TestAnalysisResponse.safeParse(data).success).toBe(true);
    expect(data).toEqual({ result: "NOT_DETECTED", outcome: "TRUE_NEGATIVE", score: null, features: null, confirmedAtMs: null, analyzedFrames: 2 });
  });

  it("관리자가 아니면 403, 토큰이 없으면 401이다", async () => {
    expect((await post(tokens.get("SOCIAL_WORKER"))).statusCode).toBe(403);
    expect((await post(tokens.get("CARE_WORKER"))).statusCode).toBe(403);
    expect((await post(undefined)).statusCode).toBe(401);
  });

  it("형식이 어긋나면 400 VALIDATION_FAILED다(프레임 없음, 정답 값 오류, t가 늘지 않음)", async () => {
    for (const bad of [{ ...body, frames: [] }, { ...body, answer: "X" }, { ...body, frames: [{ t: 5, lm }, { t: 5, lm }] }]) {
      const res = await post(tokens.get("ADMIN"), bad);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_FAILED");
    }
  });

  it("사건을 만들지 않고, 요청한 좌표를 로그에 남기지 않는다", async () => {
    expect(await db.select().from(incidents)).toHaveLength(0);
    expect(logLines.some((line) => line.includes('"lm"'))).toBe(false);
  });
});
