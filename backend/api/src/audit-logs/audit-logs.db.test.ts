import { randomBytes, randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger, encodeCursor, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { buildApp } from "../app.js";

// 이슈 #192(감사 로그 조회 F-ADM-03)의 완료 조건을 실제 PostgreSQL로 확인합니다(`TEST_DB_URL`이 있을 때만 돕니다).
// 이름·전화번호·주소는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const { auditLogs, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type AuditInsert = typeof auditLogs.$inferInsert;

const NAME_MARK = "가상이름표시";
const PHONE = "010-9999-1234";
const DETAIL_MARK = "DETAIL_MARK_SHOULD_NOT_LEAK";
const ALLOWED_KEYS = ["action", "actorId", "actorType", "id", "occurredAt", "result", "targetId", "targetType"];

interface Item {
  id: string;
  occurredAt: string;
  actorType: string;
  actorId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  result: string;
}

describe.skipIf(!TEST_DB_URL)("감사 로그 조회 `GET /audit-logs` (#192)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let adminToken: string;
  let alice: string;
  let bob: string;
  const reportId = randomUUID();
  const recipientId = randomUUID();
  const deviceId = randomUUID();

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
    });
    const adminUser = await makeUser("ADMIN");
    adminToken = tokenOf(adminUser.id, "ADMIN");
    alice = (await makeUser("SOCIAL_WORKER")).id;
    bob = (await makeUser("CARE_WORKER")).id;

    // 12/1 ~ 12/5 사이의 기록. 12/3 09:00에는 같은 시각의 줄을 셋 둬서 커서가 ID로 순서를 가르는지 봅니다.
    const at = (iso: string) => new Date(iso);
    const base = { result: "SUCCESS", detail: { marker: DETAIL_MARK }, traceId: "trace-should-not-leak" } as const;
    const rows: AuditInsert[] = [
      { ...base, eventId: randomUUID(), actorType: "USER", actorId: alice, action: "REPORT_VIEWED", targetType: "REPORT", targetId: reportId, occurredAt: at("2026-12-01T09:00:00+09:00") },
      { ...base, eventId: randomUUID(), actorType: "USER", actorId: bob, action: "REPORT_VIEWED", targetType: "REPORT", targetId: reportId, occurredAt: at("2026-12-02T09:00:00+09:00") },
      { ...base, eventId: randomUUID(), actorType: "USER", actorId: alice, action: "RECIPIENT_ADDRESS_VIEWED", targetType: "RECIPIENT", targetId: recipientId, occurredAt: at("2026-12-03T09:00:00+09:00") },
      { ...base, eventId: randomUUID(), actorType: "USER", actorId: bob, action: "RECIPIENT_ADDRESS_VIEWED", targetType: "RECIPIENT", targetId: recipientId, occurredAt: at("2026-12-03T09:00:00+09:00") },
      { ...base, eventId: randomUUID(), actorType: "USER", actorId: alice, action: "REPORT_APPROVED", targetType: "REPORT", targetId: reportId, occurredAt: at("2026-12-03T09:00:00+09:00") },
      // 기기가 주체인 보안 이벤트. 주체 ID가 우연히 alice와 같아도 사용자 필터에는 나오지 않아야 합니다.
      { ...base, eventId: randomUUID(), actorType: "DEVICE", actorId: alice, action: "DEVICE_EVENT_TOO_OLD", targetType: "DEVICE", targetId: deviceId, result: "FAILURE", detail: { securityEvent: true, marker: DETAIL_MARK }, occurredAt: at("2026-12-04T09:00:00+09:00") },
      { ...base, eventId: randomUUID(), actorType: "SYSTEM", actorId: null, action: "EMERGENCY_CALL_ADDRESS_DECRYPTED", targetType: "INCIDENT", targetId: randomUUID(), occurredAt: at("2026-12-05T09:00:00+09:00") },
    ];
    await db.insert(auditLogs).values(rows);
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

  async function makeUser(role: Role) {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}@example.test`,
        passwordHash: "argon2id$test",
        name: `${NAME_MARK}${role}`,
        phoneEnc: PHONE,
        role,
        status: "ACTIVE",
        agencyId: null,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    return row!;
  }

  const list = (query: Record<string, string> = {}, token: string | null = adminToken) =>
    app.inject({
      method: "GET",
      url: "/api/v1/audit-logs",
      query,
      headers: token === null ? {} : { authorization: `Bearer ${token}` },
    });

  async function itemsOf(query: Record<string, string> = {}): Promise<Item[]> {
    const res = await list(query);
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { data: Item[] }).data;
  }

  // ── 완료 조건 3: 관리자가 아닌 계정은 403 ─────────────────────────────
  describe("권한", () => {
    it.each(["CARE_WORKER", "SOCIAL_WORKER", "GUARDIAN"] as const)("%s 계정은 403 AUTH_ROLE_FORBIDDEN", async (role) => {
      const user = await makeUser(role);
      const res = await list({}, tokenOf(user.id, role));
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("AUTH_ROLE_FORBIDDEN");
      expect(res.body).not.toContain(reportId);
    });

    it("토큰이 없으면 401", async () => {
      const res = await list({}, null);
      expect(res.statusCode).toBe(401);
    });

    it("관리자는 200이고 시각 최신순(같은 시각은 ID 내림차순)으로 받는다", async () => {
      const res = await list();
      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      const body = res.json() as { data: Item[]; meta: { nextCursor: string | null; traceId: string } };
      expect(body.data).toHaveLength(7);
      expect(body.meta.nextCursor).toBeNull();
      const keys = body.data.map((item) => [Date.parse(item.occurredAt), item.id] as const);
      const sorted = [...keys].sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0));
      expect(keys).toEqual(sorted);
    });
  });

  // ── 완료 조건 1: 기간·사용자·동작 필터가 각각 결과를 좁힌다 ─────────────
  describe("필터", () => {
    it("기간: `from` 이상 `to` 미만만 나온다", async () => {
      const items = await itemsOf({ from: "2026-12-02T09:00:00+09:00", to: "2026-12-04T09:00:00+09:00" });
      expect(items).toHaveLength(4);
      for (const item of items) {
        expect(Date.parse(item.occurredAt)).toBeGreaterThanOrEqual(Date.parse("2026-12-02T09:00:00+09:00"));
        expect(Date.parse(item.occurredAt)).toBeLessThan(Date.parse("2026-12-04T09:00:00+09:00"));
      }
      expect(await itemsOf({ from: "2026-12-05T00:00:00+09:00" })).toHaveLength(1);
      expect(await itemsOf({ to: "2026-12-02T00:00:00+09:00" })).toHaveLength(1);
    });

    it("사용자: 그 사용자가 한 기록만 나오고, 같은 ID의 기기 기록은 나오지 않는다", async () => {
      const items = await itemsOf({ actorId: alice });
      expect(items).toHaveLength(3);
      for (const item of items) expect(item).toMatchObject({ actorType: "USER", actorId: alice });
      expect(await itemsOf({ actorId: randomUUID() })).toEqual([]);
    });

    it("동작: 그 동작 코드만 나온다", async () => {
      const items = await itemsOf({ action: "RECIPIENT_ADDRESS_VIEWED" });
      expect(items).toHaveLength(2);
      for (const item of items) expect(item).toMatchObject({ action: "RECIPIENT_ADDRESS_VIEWED", targetType: "RECIPIENT", targetId: recipientId });
      expect(await itemsOf({ action: "ADMIN_MOCK_FALL_TRIGGERED" })).toEqual([]);
    });

    it("필터를 함께 보내면 모두 맞는 줄만 나온다", async () => {
      const items = await itemsOf({ actorId: bob, action: "REPORT_VIEWED", from: "2026-12-02T00:00:00+09:00", to: "2026-12-03T00:00:00+09:00" });
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ actorId: bob, action: "REPORT_VIEWED" });
      expect(await itemsOf({ actorId: bob, action: "REPORT_APPROVED" })).toEqual([]);
    });

    it("시스템·기기 기록도 그대로 보인다(시스템은 `actorId`가 null)", async () => {
      const [system] = await itemsOf({ action: "EMERGENCY_CALL_ADDRESS_DECRYPTED" });
      expect(system).toMatchObject({ actorType: "SYSTEM", actorId: null, targetType: "INCIDENT" });
      const [device] = await itemsOf({ action: "DEVICE_EVENT_TOO_OLD" });
      expect(device).toMatchObject({ actorType: "DEVICE", result: "FAILURE", targetId: deviceId });
    });
  });

  describe("커서", () => {
    it("limit=2로 넘기면 같은 시각의 줄도 빠지거나 겹치지 않고 전체와 같다", async () => {
      const all = await itemsOf();
      const seen: Item[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 10; page += 1) {
        const res = await list(cursor ? { limit: "2", cursor } : { limit: "2" });
        expect(res.statusCode, res.body).toBe(200);
        const body = res.json() as { data: Item[]; meta: { nextCursor: string | null } };
        expect(body.data.length).toBeLessThanOrEqual(2);
        seen.push(...body.data);
        cursor = body.meta.nextCursor;
        if (cursor === null) break;
      }
      expect(cursor).toBeNull();
      expect(seen.map((item) => item.id)).toEqual(all.map((item) => item.id));
    });

    it("커서와 필터를 함께 쓸 수 있다", async () => {
      const first = await list({ actorId: alice, limit: "2" });
      const body = first.json() as { data: Item[]; meta: { nextCursor: string } };
      expect(body.data).toHaveLength(2);
      const rest = await itemsOf({ actorId: alice, limit: "2", cursor: body.meta.nextCursor });
      expect(rest).toHaveLength(1);
      expect(rest[0]?.actorId).toBe(alice);
    });
  });

  // ── 완료 조건 2: 응답에 개인정보 값이 없다 ──────────────────────────────
  describe("응답의 허용 목록", () => {
    it("한 줄은 허용한 8칸뿐이고, 이름·전화번호·detail·eventId·traceId가 응답에 없다", async () => {
      const res = await list();
      const items = (res.json() as { data: Item[] }).data;
      for (const item of items) expect(Object.keys(item).sort()).toEqual(ALLOWED_KEYS);
      expect(res.body).not.toContain(NAME_MARK);
      expect(res.body).not.toContain(PHONE);
      expect(res.body).not.toContain(DETAIL_MARK);
      expect(res.body).not.toContain("trace-should-not-leak");
      expect(res.body).not.toContain("securityEvent");
      expect(res.body).not.toContain("eventId");
    });
  });

  describe("잘못된 쿼리", () => {
    it.each([
      ["모르는 동작 코드", { action: "UNKNOWN_ACTION" }],
      ["UUID가 아닌 사용자", { actorId: "not-a-uuid" }],
      ["오프셋 없는 시각", { from: "2026-12-01T00:00:00" }],
      ["`to`가 `from`과 같음", { from: "2026-12-02T00:00:00+09:00", to: "2026-12-02T00:00:00+09:00" }],
      ["limit 101", { limit: "101" }],
      ["깨진 커서", { cursor: "not-a-cursor" }],
      ["시각이 아닌 커서", { cursor: encodeCursor({ t: "abc", i: randomUUID() }) }],
      ["없는 날짜의 커서", { cursor: encodeCursor({ t: "2026-02-30 00:00:00+00", i: randomUUID() }) }],
    ])("%s → 400 VALIDATION_FAILED", async (_name, query) => {
      const res = await list(query as Record<string, string>);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_FAILED");
    });
  });

  it("조회해도 감사 로그 행이 늘지 않는다(감사 로그 열람은 F-OPS-05 기록 대상이 아님)", async () => {
    const before = await db.$count(auditLogs);
    await itemsOf();
    expect(await db.$count(auditLogs)).toBe(before);
  });
});
