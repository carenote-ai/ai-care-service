import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, count, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LoginResponse, Me } from "@ai-care/contracts";
import { createFieldCipher, createLogger, hashPassword, loadConfig, type KmsLike } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { buildApp } from "../app.js";
import { createFirstAdmin, runCreateAdmin } from "./first-admin.js";

// 이슈 #387 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 경우마다 임시 데이터베이스를 만들고 끝나면 지웁니다. 이메일·비밀번호·키는 매번 만든 무작위 가짜 값이고, KMS는 가짜로 대신합니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const API_DIR = fileURLToPath(new URL("../..", import.meta.url));
const config = loadConfig();
const { users } = schema;

type Db = ReturnType<typeof drizzle<typeof schema>>;

const newInput = () => {
  const tag = randomBytes(4).toString("hex");
  return {
    ADMIN_EMAIL: `first-admin-${tag}@example.test`,
    ADMIN_PASSWORD: `pw${randomBytes(9).toString("hex")}1`,
    ADMIN_NAME: `가상관리자${tag}`,
    ADMIN_PHONE: `010-0000-${String(randomBytes(2).readUInt16BE() % 10_000).padStart(4, "0")}`,
  };
};

/** 가짜 KMS: 평문을 그대로 돌려주되 encryption context를 앞에 붙여, 다른 `purpose`로는 풀리지 않게 합니다. */
function fakeKms() {
  const calls: { keyId: string; purpose: string | undefined }[] = [];
  const kms: KmsLike = {
    async encrypt({ keyId, plaintext, context }) {
      calls.push({ keyId, purpose: context.purpose });
      return Buffer.concat([Buffer.from(`${context.purpose}|`), Buffer.from(plaintext)]);
    },
    async decrypt({ ciphertext, context }) {
      const text = Buffer.from(ciphertext).toString("utf8");
      const prefix = `${context.purpose}|`;
      if (!text.startsWith(prefix)) throw new Error("purpose가 다릅니다");
      return Buffer.from(text.slice(prefix.length));
    },
  };
  return { kms, calls };
}

describe.skipIf(!TEST_DB_URL)("운영 첫 관리자 계정 생성 명령 (#387)", () => {
  const created: string[] = [];

  async function tempDb(): Promise<{ url: string; pool: pg.Pool; db: Db }> {
    const name = `ai_care_test_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    created.push(name);
    const url = new URL(TEST_DB_URL as string);
    url.pathname = `/${name}`;
    const pool = new pg.Pool({ connectionString: url.toString() });
    // 정리 때 `DROP DATABASE … WITH (FORCE)`가 닫히는 중인 연결을 끊어도 시험이 실패하지 않게 합니다(#812).
    pool.on("error", () => {});
    await migrateUp(pool);
    return { url: url.toString(), pool, db: drizzle(pool, { schema }) };
  }

  const pools: pg.Pool[] = [];
  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    for (const name of created) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });

  /** 같은 프로세스에서 명령을 돌립니다. 로그 줄을 모아 돌려줍니다. */
  const run = async (url: string, env: NodeJS.ProcessEnv, createKms?: () => KmsLike) => {
    const lines: string[] = [];
    const code = await runCreateAdmin({
      env: { DB_URL: url, ...env },
      logger: createLogger({ service: "test", level: "debug", write: (line) => void lines.push(line) }),
      openDb: (dbUrl) => {
        const pool = new pg.Pool({ connectionString: dbUrl });
        pool.on("error", () => {});
        return { db: drizzle(pool, { schema }), close: () => pool.end() };
      },
      ...(createKms ? { createKms } : {}),
    });
    return { code, output: lines.join("\n") };
  };

  const adminCount = async (db: Db) =>
    (await db.select({ n: count() }).from(users).where(and(eq(users.role, "ADMIN"), eq(users.status, "ACTIVE"))))[0]!.n;

  const expectNoSecrets = (output: string, input: Record<string, string>) => {
    for (const value of Object.values(input)) expect(output).not.toContain(value);
  };

  describe("로컬 키로 처음·두 번째 실행", () => {
    let ctx: Awaited<ReturnType<typeof tempDb>>;
    const key = randomBytes(32);
    const input = newInput();
    const env = { ...input, FIELD_ENCRYPTION_LOCAL_KEY: key.toString("base64") };

    beforeAll(async () => {
      ctx = await tempDb();
      pools.push(ctx.pool);
    });

    it("처음 실행하면 관리자 1명이 생기고, 그 계정으로 로그인(ADMIN_WEB)과 GET /users/me가 된다", async () => {
      const { code, output } = await run(ctx.url, env);
      expect(code).toBe(0);
      expect(await adminCount(ctx.db)).toBe(1);
      expectNoSecrets(output, input);

      const [row] = await ctx.db.select().from(users).where(eq(users.loginId, input.ADMIN_EMAIL));
      expect(row).toMatchObject({ role: "ADMIN", status: "ACTIVE", agencyId: null, mustChangePassword: false, termsVersion: "v1", approvedBy: null });
      expect(output).toContain(row!.id);
      const cipher = createFieldCipher({ kind: "local", service: "api", key });
      expect(await cipher.decrypt("email", row!.emailEnc!)).toBe(input.ADMIN_EMAIL);
      expect(await cipher.decrypt("phone", row!.phoneEnc)).toBe(input.ADMIN_PHONE);

      const secret = randomBytes(24).toString("hex");
      const webOrigin = "https://admin.example.test";
      const logger = createLogger({ service: "test", write: () => undefined });
      const app = await buildApp({
        logger,
        checkDatabase: async () => undefined,
        auth: { db: ctx.db, config, jwtSecret: secret, webOrigins: [webOrigin], secureCookie: true, logger },
      });
      try {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/auth/sessions",
          payload: { loginId: input.ADMIN_EMAIL, password: input.ADMIN_PASSWORD, clientType: "ADMIN_WEB", tokenDelivery: "COOKIE" },
        });
        expect(res.statusCode).toBe(200);
        const body = LoginResponse.parse((res.json() as { data: unknown }).data);
        expect(body).toMatchObject({ accountStatus: "ACTIVE", mustChangePassword: false, refreshToken: null });
        const me = await app.inject({ method: "GET", url: "/api/v1/users/me", headers: { authorization: `Bearer ${body.accessToken}` } });
        expect(me.statusCode).toBe(200);
        expect(Me.parse((me.json() as { data: unknown }).data)).toMatchObject({ id: row!.id, role: "ADMIN", status: "ACTIVE" });
        // 담당자 앱(CARE_APP)으로는 관리자 로그인을 거부합니다(F-AUTH-04).
        const careApp = await app.inject({
          method: "POST",
          url: "/api/v1/auth/sessions",
          payload: { loginId: input.ADMIN_EMAIL, password: input.ADMIN_PASSWORD, clientType: "CARE_APP" },
        });
        expect(careApp.statusCode).toBe(403);
      } finally {
        await app.close();
      }
    });

    it("두 번째 실행은 아무것도 바꾸지 않고 종료 코드 0 (관리자 수 1 유지)", async () => {
      const before = await ctx.db.select().from(users);
      const other = newInput();
      const { code, output } = await run(ctx.url, { ...other, FIELD_ENCRYPTION_LOCAL_KEY: key.toString("base64") });
      expect(code).toBe(0);
      expect(output).toContain("이미 관리자가 있습니다");
      expectNoSecrets(output, other);
      expect(await ctx.db.select().from(users)).toEqual(before);
      expect(await adminCount(ctx.db)).toBe(1);
    });
  });

  it("NODE_ENV=production과 FIELD_ENCRYPTION_KMS_KEY_ID가 있으면 KMS(가짜)로 암호화한다", async () => {
    const ctx = await tempDb();
    pools.push(ctx.pool);
    const input = newInput();
    const keyId = "alias/fake-test-key";
    const { kms, calls } = fakeKms();
    const { code, output } = await run(ctx.url, { ...input, NODE_ENV: "production", FIELD_ENCRYPTION_KMS_KEY_ID: keyId }, () => kms);
    expect(code).toBe(0);
    expect(output).toContain('"encryption":"kms"');
    expect(output).not.toContain(keyId);
    expectNoSecrets(output, input);
    expect(calls.map((c) => c.purpose).sort()).toEqual(["email", "phone"]);
    expect(calls.every((c) => c.keyId === keyId)).toBe(true);

    const [row] = await ctx.db.select().from(users).where(eq(users.loginId, input.ADMIN_EMAIL));
    expect(row!.emailEnc).toMatch(/^kms:v1:/);
    expect(row!.phoneEnc).toMatch(/^kms:v1:/);
    const cipher = createFieldCipher({ kind: "kms", service: "api", keyId, kms });
    expect(await cipher.decrypt("email", row!.emailEnc!)).toBe(input.ADMIN_EMAIL);
    expect(await cipher.decrypt("phone", row!.phoneEnc)).toBe(input.ADMIN_PHONE);
  });

  it("동시에 여러 번 돌려도 관리자는 한 명만 생긴다", async () => {
    const ctx = await tempDb();
    pools.push(ctx.pool);
    const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });
    const inputs = Array.from({ length: 4 }, () => {
      const i = newInput();
      return { email: i.ADMIN_EMAIL, password: i.ADMIN_PASSWORD, name: i.ADMIN_NAME, phone: i.ADMIN_PHONE };
    });
    // 각각 다른 연결(풀)로 불러 실제로 겹치게 합니다.
    const extraPools = inputs.map(() => new pg.Pool({ connectionString: ctx.url }));
    for (const each of extraPools) each.on("error", () => {});
    pools.push(...extraPools);
    const results = await Promise.all(inputs.map((input, i) => createFirstAdmin({ db: drizzle(extraPools[i]!, { schema }), cipher }, input)));
    expect(results.filter((r) => r.status === "created")).toHaveLength(1);
    expect(results.filter((r) => r.status === "exists")).toHaveLength(3);
    expect(await adminCount(ctx.db)).toBe(1);
  });

  it("같은 로그인 ID를 정지된 계정이 쓰고 있으면 만들지 않고 종료 코드 1", async () => {
    const ctx = await tempDb();
    pools.push(ctx.pool);
    const key = randomBytes(32);
    const cipher = createFieldCipher({ kind: "local", service: "api", key });
    const input = newInput();
    await ctx.db.insert(users).values({
      loginId: input.ADMIN_EMAIL,
      passwordHash: await hashPassword(input.ADMIN_PASSWORD),
      name: "가상정지관리자",
      phoneEnc: await cipher.encrypt("phone", "010-0000-0000"),
      role: "ADMIN",
      status: "SUSPENDED",
      termsVersion: "v1",
      termsAgreedAt: new Date(),
    });
    const { code, output } = await run(ctx.url, { ...input, FIELD_ENCRYPTION_LOCAL_KEY: key.toString("base64") });
    expect(code).toBe(1);
    expect(output).toContain("ADMIN_EMAIL");
    expectNoSecrets(output, input);
    expect((await ctx.db.select({ n: count() }).from(users))[0]!.n).toBe(1);
  });

  it("INSERT 단계에서 DB 오류가 나면 종료 코드 1이고, 로그에 입력값·해시·암호문이 없다 (PR #396 검토)", async () => {
    const ctx = await tempDb();
    pools.push(ctx.pool);
    // users에 INSERT를 막는 트리거로 drizzle `DrizzleQueryError`(메시지에 params 전체가 들어감)를 일으킵니다.
    await ctx.pool.query(`
      CREATE FUNCTION reject_insert() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'insert blocked by test'; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER reject_users_insert BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION reject_insert();
    `);
    const input = newInput();
    const { code, output } = await run(ctx.url, { ...input, FIELD_ENCRYPTION_LOCAL_KEY: randomBytes(32).toString("base64") });
    expect(code).toBe(1);
    expect(output).toContain("관리자를 만들지 못했습니다");
    expect(output).toContain('"errCode":"P0001"');
    expectNoSecrets(output, input);
    for (const marker of ["$argon2id", "local:v1:", "params", "Failed query", "insert blocked"]) expect(output).not.toContain(marker);
    expect((await ctx.db.select({ n: count() }).from(users))[0]!.n).toBe(0);
  });

  describe("명령 진입점(src/db/create-admin.ts)", () => {
    const spawn = (env: Record<string, string>) =>
      spawnSync(process.execPath, ["--import", "tsx", "src/db/create-admin.ts"], {
        cwd: API_DIR,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          NODE_ENV: "test",
          ...env,
        },
      });

    it("값이 모두 있으면 종료 코드 0으로 관리자를 만들고, 다시 실행해도 0이며, 출력에 값이 없다", async () => {
      const ctx = await tempDb();
      pools.push(ctx.pool);
      const input = newInput();
      const env = { DB_URL: ctx.url, ...input, FIELD_ENCRYPTION_LOCAL_KEY: randomBytes(32).toString("base64") };
      const first = spawn(env);
      expect(first.status).toBe(0);
      const second = spawn(env);
      expect(second.status).toBe(0);
      expect(await adminCount(ctx.db)).toBe(1);
      for (const out of [first, second]) expectNoSecrets(`${out.stdout}\n${out.stderr}`, input);
    });

    it("입력 환경변수가 빠지면 빠진 키 이름만 알리고 종료 코드 1", () => {
      const input = newInput();
      const result = spawn({ DB_URL: "postgres://user:pw@127.0.0.1:1/never-used", ADMIN_EMAIL: input.ADMIN_EMAIL, ADMIN_NAME: input.ADMIN_NAME });
      expect(result.status).toBe(1);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain("ADMIN_PASSWORD");
      expect(output).toContain("ADMIN_PHONE");
      expectNoSecrets(output, { ADMIN_EMAIL: input.ADMIN_EMAIL, ADMIN_NAME: input.ADMIN_NAME });
    });
  });
});
