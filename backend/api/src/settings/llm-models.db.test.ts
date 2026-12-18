import { randomBytes, randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdminLlmModelChangedDetail, LlmModelSettingsResponse, LlmModelTaskSetting } from "@ai-care/contracts";
import {
  createLlmModelPicker,
  createLogger,
  createMemoryDedupe,
  createOpsAlerter,
  FakeOpsAlertTransport,
  issueAccessToken,
  loadAppliedConfig,
  opsAlertPolicyFromConfig,
  readLlmModelEnv,
  type LlmModelEnv,
} from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { buildApp } from "../app.js";

// 이슈 #417(관리자가 작업마다 LLM 모델 별칭 고르기)의 완료 조건을 실제 PostgreSQL로 확인합니다(`TEST_DB_URL`이 있을 때만 돕니다). 계정은 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const SECRET = randomBytes(24).toString("hex");
const { auditLogs, llmModelSettings, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];

const BASE = "/api/v1/settings/llm-models";
// 로컬 예시(06장 3-10): 허용 목록 report·chat·ollama, 처음 값 report(챗봇 chat)
const ENV = { LLM_PROVIDER: "litellm", LLM_BASE_URL: "http://llm.test", LLM_MODEL: "report", LLM_CHAT_MODEL: "chat", LLM_ALLOWED_MODELS: "report,chat,ollama" };

describe.skipIf(!TEST_DB_URL)("LLM 모델 별칭 GET·PUT /settings/llm-models (#417)", () => {
  const applied = loadAppliedConfig();
  const models = readLlmModelEnv(ENV)!;
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let adminId: string;
  let adminToken: string;

  const tokenOf = (userId: string, role: Role) => issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: applied.config.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role) {
    const [row] = await db
      .insert(users)
      .values({ loginId: `u-${randomUUID()}@example.test`, passwordHash: "argon2id$test", name: `가상${role}`, phoneEnc: "test-only", role, status: "ACTIVE", agencyId: null, termsVersion: "v1", termsAgreedAt: new Date() })
      .returning();
    return row!;
  }

  const buildWith = (llmModels: LlmModelEnv) =>
    buildApp({ logger: createLogger({ service: "test", write: () => undefined }), checkDatabase: async () => undefined, settings: { db, jwtSecret: SECRET, applied, llmModels } });
  const auth = (token: string | null) => (token ? { authorization: `Bearer ${token}` } : {});
  const get = (token: string | null = adminToken, target = app) => target.inject({ method: "GET", url: BASE, headers: auth(token) });
  const put = (task: string, body: unknown, token: string | null = adminToken) =>
    app.inject({ method: "PUT", url: `${BASE}/${task}`, headers: auth(token), payload: body as Record<string, unknown> });
  const dataOf = <T>(res: { json: () => unknown }) => (res.json() as { data: T }).data;
  const errorCode = (res: { json: () => unknown }) => (res.json() as { error: { code: string } }).error.code;
  const changes = () => db.select().from(auditLogs).where(eq(auditLogs.action, "ADMIN_LLM_MODEL_CHANGED")).orderBy(desc(auditLogs.occurredAt));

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
    app = await buildWith(models);
    adminId = (await makeUser("ADMIN")).id;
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

  it("줄이 없으면 작업 세 줄 모두 처음 값이고, 응답에 주소·키가 없으며, 조회는 ADMIN_SETTINGS_VIEWED를 남긴다", async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const data = LlmModelSettingsResponse.parse(dataOf(res));
    expect(data).toEqual({
      allowedModels: ["report", "chat", "ollama"],
      tasks: [
        { task: "DOCUMENT_EXTRACT", modelAlias: "report", defaultModel: "report", isDefault: true, updatedAt: null },
        { task: "DAILY_REPORT", modelAlias: "report", defaultModel: "report", isDefault: true, updatedAt: null },
        { task: "CHAT", modelAlias: "chat", defaultModel: "chat", isDefault: true, updatedAt: null },
      ],
    });
    expect(res.body).not.toContain("llm.test");
    const [viewed] = await db.select().from(auditLogs).where(eq(auditLogs.action, "ADMIN_SETTINGS_VIEWED")).orderBy(desc(auditLogs.occurredAt)).limit(1);
    expect(viewed).toMatchObject({ actorId: adminId, targetType: "SETTINGS", targetId: null, result: "SUCCESS", detail: { view: "LLM_MODELS" } });
  });

  it("DAILY_REPORT를 ollama로 바꾸면 저장되고, 감사 로그 detail은 task·previousModel·newModel만이며 대상 ID는 null이다", async () => {
    const res = await put("DAILY_REPORT", { modelAlias: "ollama" });
    expect(res.statusCode).toBe(200);
    const row = LlmModelTaskSetting.parse(dataOf(res));
    expect(row).toMatchObject({ task: "DAILY_REPORT", modelAlias: "ollama", defaultModel: "report", isDefault: false });
    expect(row.updatedAt).not.toBeNull();
    const [saved] = await db.select().from(llmModelSettings).where(eq(llmModelSettings.task, "DAILY_REPORT"));
    expect(saved).toMatchObject({ modelAlias: "ollama", updatedBy: adminId });
    const [change] = await changes();
    expect(change).toMatchObject({ actorId: adminId, targetType: "SETTINGS", targetId: null, result: "SUCCESS" });
    expect(AdminLlmModelChangedDetail.parse(change!.detail)).toEqual({ task: "DAILY_REPORT", previousModel: "report", newModel: "ollama" });
    expect(Object.keys(change!.detail as object).sort()).toEqual(["newModel", "previousModel", "task"]);

    const after = LlmModelSettingsResponse.parse(dataOf(await get()));
    expect(after.tasks.find((t) => t.task === "DAILY_REPORT")).toMatchObject({ modelAlias: "ollama", isDefault: false });
    expect(after.tasks.find((t) => t.task === "DOCUMENT_EXTRACT")).toMatchObject({ modelAlias: "report", isDefault: true });
  });

  it("modelAlias: null이면 저장된 줄을 지워 처음 값으로 돌아가고, 감사 로그의 newModel은 처음 값이다", async () => {
    await put("CHAT", { modelAlias: "ollama" });
    const res = await put("CHAT", { modelAlias: null });
    expect(res.statusCode).toBe(200);
    expect(LlmModelTaskSetting.parse(dataOf(res))).toEqual({ task: "CHAT", modelAlias: "chat", defaultModel: "chat", isDefault: true, updatedAt: null });
    expect(await db.select().from(llmModelSettings).where(eq(llmModelSettings.task, "CHAT"))).toEqual([]);
    const [change] = await changes();
    expect(change!.detail).toEqual({ task: "CHAT", previousModel: "ollama", newModel: "chat" });
  });

  it("허용 목록에 없는 별칭은 400 LLM_MODEL_NOT_ALLOWED, {task}가 LlmTask가 아니거나 본문이 틀리면 400 VALIDATION_FAILED이고 저장·감사 로그가 없다", async () => {
    const before = (await changes()).length;
    const notAllowed = await put("DAILY_REPORT", { modelAlias: "deepseek" });
    expect(notAllowed.statusCode).toBe(400);
    expect(errorCode(notAllowed)).toBe("LLM_MODEL_NOT_ALLOWED");
    for (const [task, body] of [
      ["INCIDENT_REPORT", { modelAlias: "report" }],
      ["daily_report", { modelAlias: "report" }],
      ["DAILY_REPORT", {}],
      ["DAILY_REPORT", { modelAlias: "" }],
      ["DAILY_REPORT", { modelAlias: 3 }],
      ["DAILY_REPORT", { modelAlias: "report", extra: 1 }],
    ] as const) {
      const res = await put(task, body);
      expect(res.statusCode, `${task} ${JSON.stringify(body)}`).toBe(400);
      expect(errorCode(res)).toBe("VALIDATION_FAILED");
    }
    expect((await changes()).length).toBe(before);
    expect((await db.select().from(llmModelSettings).where(eq(llmModelSettings.task, "DAILY_REPORT")))[0]!.modelAlias).toBe("ollama");
  });

  it("관리자가 아니면 403 AUTH_ROLE_FORBIDDEN, 토큰이 없으면 401이고 감사 로그를 남기지 않는다", async () => {
    const before = (await db.select().from(auditLogs)).length;
    for (const role of ["SOCIAL_WORKER", "CARE_WORKER", "GUARDIAN"] as const) {
      const token = tokenOf((await makeUser(role)).id, role);
      const g = await get(token);
      const p = await put("DAILY_REPORT", { modelAlias: "report" }, token);
      expect([g.statusCode, p.statusCode]).toEqual([403, 403]);
      expect(errorCode(g)).toBe("AUTH_ROLE_FORBIDDEN");
    }
    expect((await get(null)).statusCode).toBe(401);
    expect((await db.select().from(auditLogs)).length).toBe(before);
  });

  it("저장된 별칭이 허용 목록에서 빠지면 조회는 처음 값과 isDefault: true이고, 워커는 처음 값으로 부르며 LLM_MODEL_FALLBACK을 작업·별칭마다 한 번 보낸다", async () => {
    // DAILY_REPORT = ollama가 저장된 상태에서 허용 목록에서 ollama를 뺀 서버
    const narrowed = readLlmModelEnv({ ...ENV, LLM_ALLOWED_MODELS: "report,chat" })!;
    const other = await buildWith(narrowed);
    try {
      const data = LlmModelSettingsResponse.parse(dataOf(await get(adminToken, other)));
      expect(data.allowedModels).toEqual(["report", "chat"]);
      expect(data.tasks.find((t) => t.task === "DAILY_REPORT")).toMatchObject({ modelAlias: "report", defaultModel: "report", isDefault: true });
    } finally {
      await other.close();
    }

    const logger = createLogger({ service: "test", write: () => undefined });
    const transport = new FakeOpsAlertTransport(logger);
    const policy = opsAlertPolicyFromConfig(applied.config);
    const sendOpsAlert = createOpsAlerter({ transport, dedupe: createMemoryDedupe(), logger, policy, sleep: () => Promise.resolve() });
    const pick = createLlmModelPicker({ db, models: narrowed, sendOpsAlert, logger });
    expect(await pick("DAILY_REPORT")).toBe("report");
    expect(await pick("DAILY_REPORT")).toBe("report");
    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]).toContain("LLM 모델을 처음 값으로 대체");
  });

  it("DB 제약: 작업은 LlmTask 세 값, 별칭은 글자 규칙(47자)만 받는다", async () => {
    await expect(db.insert(llmModelSettings).values({ task: "INCIDENT_REPORT" as "CHAT", modelAlias: "report", updatedBy: adminId })).rejects.toThrow();
    await expect(db.insert(llmModelSettings).values({ task: "DOCUMENT_EXTRACT", modelAlias: "a".repeat(48), updatedBy: adminId })).rejects.toThrow();
    await expect(db.insert(llmModelSettings).values({ task: "DOCUMENT_EXTRACT", modelAlias: "나쁜", updatedBy: adminId })).rejects.toThrow();
  });
});
