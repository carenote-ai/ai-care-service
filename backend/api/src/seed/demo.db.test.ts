import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, count, eq, isNotNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { LoginResponse, Me } from "@ai-care/contracts";
import { createFieldCipher, createLogger, loadConfig, type KmsLike } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { buildApp } from "../app.js";
import { createFirstAdmin } from "../users/first-admin.js";
import { runSeedDemo } from "./demo.js";
import { SEED_IDS, SEED_LOGIN_IDS } from "./ids.js";

// 운영 시연 시드 명령(`src/db/seed-demo.ts`, 12/9 회의 결정)을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다.
// 경우마다 임시 데이터베이스를 만들고 끝나면 지웁니다. 이메일·비밀번호·키는 매번 만든 무작위 가짜 값이고, KMS는 가짜로 대신합니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const API_DIR = fileURLToPath(new URL("../..", import.meta.url));
const config = loadConfig();
const { users, incidents, reports, recipients } = schema;
const KEY_ID = "alias/fake-demo-seed-key";

type Db = ReturnType<typeof drizzle<typeof schema>>;

const newInput = () => {
  const pw = () => `pw${randomBytes(9).toString("hex")}1`;
  return {
    SEED_ADMIN_EMAIL: `demo-admin-${randomBytes(4).toString("hex")}@example.test`,
    SEED_ADMIN_PASSWORD: pw(),
    SEED_CARE_WORKER_PASSWORD: pw(),
    SEED_SOCIAL_WORKER_PASSWORD: pw(),
    SEED_GUARDIAN_PASSWORD: pw(),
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

describe.skipIf(!TEST_DB_URL)("운영 시연 시드 명령 (12/9 회의)", () => {
  const created: string[] = [];
  const pools: pg.Pool[] = [];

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
    pools.push(pool);
    await migrateUp(pool);
    return { url: url.toString(), pool, db: drizzle(pool, { schema }) };
  }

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
    const code = await runSeedDemo({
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

  const expectNoSecrets = (output: string, input: Record<string, string>) => {
    for (const value of Object.values(input)) expect(output).not.toContain(value);
  };

  const tableCounts = async (pool: pg.Pool) => {
    const out: Record<string, number> = {};
    for (const table of ["agencies", "users", "recipients", "recipient_assignments", "guardians", "devices", "visit_logs", "incidents", "incident_actions", "incident_devices", "reports"]) {
      out[table] = Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]!.n);
    }
    return out;
  };

  const loginAndMe = async (db: Db, loginId: string, password: string, clientType: "CARE_APP" | "ADMIN_WEB") => {
    const logger = createLogger({ service: "test", write: () => undefined });
    const app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      auth: { db, config, jwtSecret: randomBytes(24).toString("hex"), webOrigins: ["https://app.example.test"], secureCookie: true, logger },
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/auth/sessions",
        payload: { loginId, password, clientType, ...(clientType === "ADMIN_WEB" ? { tokenDelivery: "COOKIE" } : {}) },
      });
      expect(res.statusCode).toBe(200);
      const body = LoginResponse.parse((res.json() as { data: unknown }).data);
      const me = await app.inject({ method: "GET", url: "/api/v1/users/me", headers: { authorization: `Bearer ${body.accessToken}` } });
      expect(me.statusCode).toBe(200);
      return Me.parse((me.json() as { data: unknown }).data);
    } finally {
      await app.close();
    }
  };

  it("운영(NODE_ENV=production)에서 KMS(가짜)로 암호화해 4계정·대상자·기기·배정을 넣고, 각 계정으로 로그인된다", async () => {
    const ctx = await tempDb();
    const input = newInput();
    const { kms, calls } = fakeKms();
    const { code, output } = await run(ctx.url, { ...input, NODE_ENV: "production", FIELD_ENCRYPTION_KMS_KEY_ID: KEY_ID }, () => kms);
    expect(code).toBe(0);
    expect(output).toContain('"encryption":"kms"');
    expect(output).not.toContain(KEY_ID);
    expectNoSecrets(output, input);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.keyId === KEY_ID)).toBe(true);

    const counts = await tableCounts(ctx.pool);
    expect(counts).toMatchObject({ users: 4, recipients: 1, recipient_assignments: 2, guardians: 1, devices: 3, incidents: 2, reports: 2 });

    const [admin] = await ctx.db.select().from(users).where(eq(users.loginId, SEED_LOGIN_IDS.admin));
    expect(admin!.emailEnc).toMatch(/^kms:v1:/);
    expect(admin!.phoneEnc).toMatch(/^kms:v1:/);
    const cipher = createFieldCipher({ kind: "kms", service: "api", keyId: KEY_ID, kms });
    expect(await cipher.decrypt("email", admin!.emailEnc!)).toBe(input.SEED_ADMIN_EMAIL);
    const [recipient] = await ctx.db.select().from(recipients).where(eq(recipients.id, SEED_IDS.recipient));
    for (const value of [recipient!.phoneEnc, recipient!.addressDetailEnc, recipient!.emergencyContactsEnc]) expect(value).toMatch(/^kms:v1:/);
    const [simulator] = await ctx.db.select().from(schema.devices).where(eq(schema.devices.id, SEED_IDS.devices.simulator));
    expect(simulator).toMatchObject({ recipientId: SEED_IDS.recipient, status: "ACTIVE", isDemoModeAllowed: true });

    expect(await loginAndMe(ctx.db, SEED_LOGIN_IDS.careWorker, input.SEED_CARE_WORKER_PASSWORD, "CARE_APP")).toMatchObject({ role: "CARE_WORKER", hasAlertAssignment: true });
    expect(await loginAndMe(ctx.db, SEED_LOGIN_IDS.socialWorker, input.SEED_SOCIAL_WORKER_PASSWORD, "CARE_APP")).toMatchObject({ role: "SOCIAL_WORKER", hasAlertAssignment: true });
    expect(await loginAndMe(ctx.db, SEED_LOGIN_IDS.guardian, input.SEED_GUARDIAN_PASSWORD, "CARE_APP")).toMatchObject({ role: "GUARDIAN" });
    expect(await loginAndMe(ctx.db, SEED_LOGIN_IDS.admin, input.SEED_ADMIN_PASSWORD, "ADMIN_WEB")).toMatchObject({ role: "ADMIN" });
  });

  it("다시 실행해도 행이 늘지 않고 종료 코드 0, 비밀번호를 바꿔 실행하면 그 값으로 로그인된다", async () => {
    const ctx = await tempDb();
    const key = randomBytes(32).toString("base64");
    const input = newInput();
    expect((await run(ctx.url, { ...input, FIELD_ENCRYPTION_LOCAL_KEY: key })).code).toBe(0);
    const before = await tableCounts(ctx.pool);
    expect((await run(ctx.url, { ...input, FIELD_ENCRYPTION_LOCAL_KEY: key })).code).toBe(0);
    expect(await tableCounts(ctx.pool)).toEqual(before);

    const changed = { ...input, SEED_CARE_WORKER_PASSWORD: `pw${randomBytes(9).toString("hex")}2` };
    const third = await run(ctx.url, { ...changed, FIELD_ENCRYPTION_LOCAL_KEY: key });
    expect(third.code).toBe(0);
    expect(third.output).toContain(SEED_LOGIN_IDS.careWorker);
    expectNoSecrets(third.output, changed);
    expect(await tableCounts(ctx.pool)).toEqual(before);
    expect(await loginAndMe(ctx.db, SEED_LOGIN_IDS.careWorker, changed.SEED_CARE_WORKER_PASSWORD, "CARE_APP")).toMatchObject({ role: "CARE_WORKER" });
  });

  it("첫 관리자 명령(#387)이 만든 운영 관리자는 바뀌지 않는다", async () => {
    const ctx = await tempDb();
    const key = randomBytes(32);
    const cipher = createFieldCipher({ kind: "local", service: "api", key });
    const first = await createFirstAdmin(
      { db: ctx.db, cipher },
      { email: `first-${randomBytes(4).toString("hex")}@example.test`, password: `pw${randomBytes(6).toString("hex")}1`, name: "가상운영관리자", phone: "010-0000-0099" },
    );
    expect(first.status).toBe("created");
    const [before] = await ctx.db.select().from(users).where(eq(users.role, "ADMIN"));

    expect((await run(ctx.url, { ...newInput(), FIELD_ENCRYPTION_LOCAL_KEY: key.toString("base64") })).code).toBe(0);
    const [after] = await ctx.db.select().from(users).where(eq(users.id, before!.id));
    expect(after).toEqual(before);
    expect((await ctx.db.select({ n: count() }).from(users).where(eq(users.role, "ADMIN")))[0]!.n).toBe(2);
  });

  it("지난 사건 예시의 표시 번호를 실제 사건이 쓰고 있으면 사건 예시만 건너뛰고 나머지는 넣는다", async () => {
    const ctx = await tempDb();
    const key = randomBytes(32).toString("base64");
    const input = newInput();
    // 시드 대상자가 아닌 다른 대상자의 실제 사건이 FALL-20261203-0001을 이미 쓰고 있는 운영 DB를 흉내 냅니다.
    const cipher = createFieldCipher({ kind: "local", service: "api", key: Buffer.from(key, "base64") });
    const [agency] = await ctx.db
      .insert(schema.agencies)
      .values({ sido: "서울특별시", sigungu: "○○구", name: "가상 다른 기관", reportEmail: "other@example.test", phone: "02-000-0001" })
      .returning({ id: schema.agencies.id });
    const [other] = await ctx.db
      .insert(recipients)
      .values({
        recipientCode: "OTHER-01",
        name: "가상다른대상자",
        birthDate: "1940-01-01",
        gender: "M",
        addressRegion: "○○시",
        addressDetailEnc: await cipher.encrypt("address", "가상 주소"),
        phoneEnc: await cipher.encrypt("phone", "010-0000-0098"),
        careGroup: "INTENSIVE",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        agencyId: agency!.id,
        emergencyContactsEnc: await cipher.encrypt("contact", "[]"),
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: false,
        status: "ACTIVE",
      })
      .returning({ id: recipients.id });
    await ctx.db.insert(incidents).values({
      displayNo: "FALL-20261203-0001",
      recipientId: other!.id,
      type: "FALL",
      status: "RESOLVED",
      escalationMode: "CHAIN",
      isTest: false,
      traceId: randomBytes(16).toString("hex"),
      sourceEventId: "72000000-0000-4000-8000-000000000001",
      detectedAt: new Date("2026-12-03T05:00:00Z"),
      receivedAt: new Date("2026-12-03T05:00:01Z"),
      currentStep: 1,
      stepEnteredAt: new Date("2026-12-03T05:00:01Z"),
      closedAt: new Date("2026-12-03T05:10:00Z"),
    });

    const { code, output } = await run(ctx.url, { ...input, FIELD_ENCRYPTION_LOCAL_KEY: key });
    expect(code).toBe(0);
    expect(output).toContain('"skipped":["incidents"]');
    const counts = await tableCounts(ctx.pool);
    expect(counts).toMatchObject({ users: 4, recipients: 2, recipient_assignments: 2, guardians: 1, devices: 3, visit_logs: 2, incidents: 1, incident_actions: 0, incident_devices: 0, reports: 1 });
    expect((await ctx.db.select({ type: reports.type }).from(reports))[0]!.type).toBe("DAILY");
    expect((await ctx.db.select({ n: count() }).from(incidents).where(and(eq(incidents.recipientId, SEED_IDS.recipient), isNotNull(incidents.id))))[0]!.n).toBe(0);
  });

  it("운영에서 FIELD_ENCRYPTION_KMS_KEY_ID가 없으면 로컬 키가 있어도 아무것도 넣지 않고 키 이름만 알리며 종료 코드 1", async () => {
    const ctx = await tempDb();
    const input = newInput();
    const { code, output } = await run(ctx.url, { ...input, NODE_ENV: "production", FIELD_ENCRYPTION_LOCAL_KEY: randomBytes(32).toString("base64") });
    expect(code).toBe(1);
    expect(output).toContain("FIELD_ENCRYPTION_KMS_KEY_ID");
    expectNoSecrets(output, input);
    expect((await tableCounts(ctx.pool)).users).toBe(0);
  });

  it("DB 오류가 나면 종료 코드 1이고 전부 되돌리며, 로그에 입력값·해시·암호문이 없다", async () => {
    const ctx = await tempDb();
    await ctx.pool.query(`
      CREATE FUNCTION reject_insert() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'insert blocked by test'; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER reject_devices_insert BEFORE INSERT ON devices FOR EACH ROW EXECUTE FUNCTION reject_insert();
    `);
    const input = newInput();
    const { code, output } = await run(ctx.url, { ...input, FIELD_ENCRYPTION_LOCAL_KEY: randomBytes(32).toString("base64") });
    expect(code).toBe(1);
    expect(output).toContain("시연 데이터를 넣지 못했습니다");
    expect(output).toContain('"errCode":"P0001"');
    expectNoSecrets(output, input);
    for (const marker of ["$argon2id", "local:v1:", "params", "Failed query", "insert blocked"]) expect(output).not.toContain(marker);
    expect((await tableCounts(ctx.pool)).users).toBe(0);
  });

  describe("명령 진입점(src/db/seed-demo.ts)", () => {
    const spawn = (env: Record<string, string>) =>
      spawnSync(process.execPath, ["--import", "tsx", "src/db/seed-demo.ts"], {
        cwd: API_DIR,
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", ...env },
      });

    it("값이 모두 있으면 종료 코드 0으로 넣고, 다시 실행해도 0이며, 출력에 값이 없다", async () => {
      const ctx = await tempDb();
      const input = newInput();
      const env = { DB_URL: ctx.url, ...input, FIELD_ENCRYPTION_LOCAL_KEY: randomBytes(32).toString("base64") };
      const first = spawn(env);
      expect(first.status).toBe(0);
      const before = await tableCounts(ctx.pool);
      const second = spawn(env);
      expect(second.status).toBe(0);
      expect(await tableCounts(ctx.pool)).toEqual(before);
      for (const out of [first, second]) expectNoSecrets(`${out.stdout}\n${out.stderr}`, input);
    });

    it("입력 환경변수가 빠지면 빠진 키 이름만 알리고 종료 코드 1", () => {
      const input = newInput();
      const result = spawn({ DB_URL: "postgres://user:pw@127.0.0.1:1/never-used", SEED_ADMIN_EMAIL: input.SEED_ADMIN_EMAIL, SEED_ADMIN_PASSWORD: input.SEED_ADMIN_PASSWORD });
      expect(result.status).toBe(1);
      const output = `${result.stdout}\n${result.stderr}`;
      for (const key of ["SEED_CARE_WORKER_PASSWORD", "SEED_SOCIAL_WORKER_PASSWORD", "SEED_GUARDIAN_PASSWORD"]) expect(output).toContain(key);
      expectNoSecrets(output, { a: input.SEED_ADMIN_EMAIL, b: input.SEED_ADMIN_PASSWORD });
    });
  });
});
