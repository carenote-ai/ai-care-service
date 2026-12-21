import { randomBytes, randomUUID } from "node:crypto";
import { VISIT_LOG_ADMIN_HIDDEN_FIELD_NAMES, VISIT_LOG_SCHEMA_VERSION, VisitLogAdminDetail, VisitLogListItem, VisitLogSensitiveView } from "@ai-care/contracts";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { buildApp } from "../app.js";

// 이슈 #139 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 실행마다 임시 DB를 만들고 끝나면 지웁니다. 사람·번호·주소는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");

const { agencies, auditLogs, documents, recipientAssignments, recipients, users, visitLogs } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type Status = (typeof visitLogs.$inferInsert)["status"];

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  meta?: { nextCursor?: string | null; traceId: string };
  error?: { code: string; details?: unknown };
}

/** 응답 줄에 있으면 안 되는 칸(메모 원문·건강 상세 수치). */
const SECRET_MEMO = "비밀-메모-원문-시험용";

describe.skipIf(!TEST_DB_URL)("안부확인 목록·관리자 가림 (#139)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  let writer: { id: string; token: string };
  let otherWriter: { id: string; token: string };
  let social: { id: string; token: string };
  let outsider: { id: string; token: string };
  let admin: { id: string; token: string };
  let guardian: { id: string; token: string };
  const logger = createLogger({ service: "test", level: "debug", write: () => undefined });

  const tokenOf = (userId: string, role: Role) => issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role, name: string) {
    const [user] = await db
      .insert(users)
      .values({ loginId: `u-${randomUUID()}`, passwordHash: "argon2id$test", name, phoneEnc: "test-only", role, status: "ACTIVE", agencyId, termsVersion: "v1", termsAgreedAt: new Date() })
      .returning();
    return { id: user!.id, token: tokenOf(user!.id, role) };
  }

  /** 대상자 하나. `assignTo`의 사용자에게 배정합니다. */
  async function newRecipient(assignTo: string[]) {
    const [row] = await db
      .insert(recipients)
      .values({
        recipientCode: `TEST-${randomBytes(3).toString("hex")}`,
        name: "가상대상자",
        birthDate: "1940-01-01",
        gender: "F",
        addressRegion: "서울특별시 종로구 가상동",
        addressDetailEnc: "test-only",
        phoneEnc: "test-only",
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
    if (assignTo.length > 0) await db.insert(recipientAssignments).values(assignTo.map((userId) => ({ recipientId: row!.id, userId })));
    return row!.id;
  }

  async function newLog(recipientId: string, careWorkerId: string, over: Partial<typeof visitLogs.$inferInsert> = {}) {
    const [row] = await db
      .insert(visitLogs)
      .values({
        recipientId,
        careWorkerId,
        schemaVersion: VISIT_LOG_SCHEMA_VERSION,
        status: "CONFIRMED" as Status,
        source: "FORM",
        visitDate: "2026-12-01",
        startTime: "10:05",
        endTime: "10:40",
        serviceType: "VISIT",
        health: "GOOD",
        mealStatus: "CONFIRMED",
        medication: "TAKEN",
        emotion: "STABLE",
        specialNote: "NONE",
        memo: SECRET_MEMO,
        temperatureC: 36.4,
        systolicBp: 124,
        diastolicBp: 78,
        confirmedAt: new Date(),
        ...over,
      })
      .returning();
    return row!.id;
  }

  async function newDocument(recipientId: string, uploadedBy: string, over: Partial<typeof documents.$inferInsert> = {}) {
    const [row] = await db
      .insert(documents)
      .values({ recipientId, uploadedBy, storageKey: `documents/${randomUUID()}.pdf`, fileSize: 1000, pageCount: 1, status: "UPLOADED", ...over })
      .returning();
    return row!.id;
  }

  beforeAll(async () => {
    dbName = `ai_care_test_${randomBytes(6).toString("hex")}`;
    const root = new pg.Client({ connectionString: TEST_DB_URL });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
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
    writer = await makeUser("CARE_WORKER", "가상지원사A");
    otherWriter = await makeUser("CARE_WORKER", "가상지원사B");
    social = await makeUser("SOCIAL_WORKER", "가상복지사");
    outsider = await makeUser("CARE_WORKER", "가상지원사C");
    admin = await makeUser("ADMIN", "가상관리자");
    guardian = await makeUser("GUARDIAN", "가상보호자");
    app = await buildApp({ logger, checkDatabase: async () => undefined, visitLogs: { db, logger, backdateDays: 7, jwtSecret: SECRET } });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    const root = new pg.Client({ connectionString: TEST_DB_URL });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function get(url: string, token: string) {
    const response = await app.inject({ method: "GET", url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` } });
    return { status: response.statusCode, body: response.json<Body>() };
  }
  const idsOf = (body: Body): string[] => (body.data as Array<{ visitLogId: string }>).map((item) => item.visitLogId);

  it("생활지원사 목록에는 배정된 대상자의 기록만 나온다(내가 쓴 것·다른 지원사가 쓴 것 모두, 배정 밖은 없음)", async () => {
    const mine = await newRecipient([writer.id]);
    const outside = await newRecipient([outsider.id]);
    const a = await newLog(mine, writer.id);
    const b = await newLog(mine, otherWriter.id, { visitDate: "2026-11-30" });
    const c = await newLog(outside, outsider.id);
    const list = await get(`/visit-logs?recipientId=${mine}`, writer.token);
    expect(list.status).toBe(200);
    expect(idsOf(list.body)).toEqual([a, b]);
    const all = await get("/visit-logs?limit=100", writer.token);
    expect(idsOf(all.body)).not.toContain(c);
    const items = (all.body.data as unknown[]).map((item) => VisitLogListItem.parse(item));
    expect(items.find((item) => item.kind === "RECORD" && item.visitLogId === a)).toMatchObject({ isMine: true });
    expect(items.find((item) => item.kind === "RECORD" && item.visitLogId === b)).toMatchObject({ isMine: false });
  });

  it("사회복지사도 배정된 대상자의 기록을 보고, 보호자는 403이다", async () => {
    const recipientId = await newRecipient([social.id]);
    const id = await newLog(recipientId, otherWriter.id);
    expect(idsOf((await get(`/visit-logs?recipientId=${recipientId}`, social.token)).body)).toEqual([id]);
    expect((await get("/visit-logs", guardian.token)).status).toBe(403);
  });

  it("확인 전 기록이 위에 모이고, 그 안과 아래는 방문일 최신순이다", async () => {
    const recipientId = await newRecipient([writer.id]);
    const old = await newLog(recipientId, writer.id, { visitDate: "2026-10-01" });
    const recent = await newLog(recipientId, writer.id, { visitDate: "2026-10-05" });
    const draftOld = await newLog(recipientId, writer.id, { status: "DRAFT", source: "PDF", visitDate: "2026-09-01", confirmedAt: null });
    const draftNew = await newLog(recipientId, writer.id, { status: "DRAFT", source: "PDF", visitDate: "2026-09-02", confirmedAt: null });
    const list = await get(`/visit-logs?recipientId=${recipientId}`, writer.token);
    expect(idsOf(list.body)).toEqual([draftNew, draftOld, recent, old]);
  });

  it("상태·입력 경로·기간으로 거를 수 있다", async () => {
    const recipientId = await newRecipient([writer.id]);
    const form = await newLog(recipientId, writer.id, { visitDate: "2026-08-10" });
    const pdf = await newLog(recipientId, writer.id, { visitDate: "2026-08-20", source: "PDF" });
    const draft = await newLog(recipientId, writer.id, { visitDate: "2026-08-30", source: "PDF", status: "DRAFT", confirmedAt: null });
    const base = `/visit-logs?recipientId=${recipientId}`;
    expect(idsOf((await get(`${base}&source=FORM`, writer.token)).body)).toEqual([form]);
    expect(idsOf((await get(`${base}&source=PDF`, writer.token)).body)).toEqual([draft, pdf]);
    expect(idsOf((await get(`${base}&status=DRAFT`, writer.token)).body)).toEqual([draft]);
    expect(idsOf((await get(`${base}&status=CONFIRMED`, writer.token)).body)).toEqual([pdf, form]);
    expect(idsOf((await get(`${base}&from=2026-08-15&to=2026-08-25`, writer.token)).body)).toEqual([pdf]);
    expect(idsOf((await get(`${base}&from=2026-08-20`, writer.token)).body)).toEqual([draft, pdf]);
    expect((await get(`${base}&from=2026-09-01&to=2026-08-01`, writer.token)).status).toBe(400);
  });

  it("취소한 기록은 기본 목록에 없고 상태를 고르면 나온다", async () => {
    const recipientId = await newRecipient([writer.id]);
    const live = await newLog(recipientId, writer.id, { visitDate: "2026-07-02" });
    const cancelled = await newLog(recipientId, writer.id, { visitDate: "2026-07-01", status: "CANCELLED" });
    expect(idsOf((await get(`/visit-logs?recipientId=${recipientId}`, writer.token)).body)).toEqual([live]);
    expect(idsOf((await get(`/visit-logs?recipientId=${recipientId}&status=CANCELLED`, writer.token)).body)).toEqual([cancelled]);
  });

  it("커서로 쪽을 넘겨도 줄이 겹치거나 빠지지 않고 확인 전이 앞쪽에 있다", async () => {
    const recipientId = await newRecipient([writer.id]);
    const ids: string[] = [];
    // 같은 방문일·같은 시각 가까이 있는 줄도 섞습니다.
    for (let i = 0; i < 3; i++) ids.push(await newLog(recipientId, writer.id, { visitDate: "2026-06-15" }));
    for (let i = 1; i <= 3; i++) ids.push(await newLog(recipientId, writer.id, { visitDate: `2026-06-0${i}` }));
    const draft = await newLog(recipientId, writer.id, { status: "DRAFT", source: "PDF", visitDate: "2026-01-01", confirmedAt: null });
    const seen: string[] = [];
    let cursor: string | null | undefined;
    let pages = 0;
    do {
      const page = await get(`/visit-logs?recipientId=${recipientId}&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, writer.token);
      expect(page.status).toBe(200);
      seen.push(...idsOf(page.body));
      cursor = page.body.meta?.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(4);
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
    expect(seen[0]).toBe(draft);
    expect([...seen].sort()).toEqual([...ids, draft].sort());
  });

  const keysOf = (body: Body): string[] => (body.data as unknown[]).map((item) => {
    const row = VisitLogListItem.parse(item);
    return row.kind === "RECORD" ? row.visitLogId : row.documentId;
  });

  it("읽는 중·추출 실패 문서는 맨 위에 올린 시각 최신순으로 나오고, 추출이 끝난 문서·파일을 지운 문서·배정 밖 문서는 없다(#152)", async () => {
    const recipientId = await newRecipient([writer.id]);
    const draft = await newLog(recipientId, writer.id, { status: "DRAFT", source: "PDF", visitDate: "2026-03-01", confirmedAt: null });
    const failed = await newDocument(recipientId, writer.id, { status: "FAILED", failReason: "글자를 읽지 못했습니다.", createdAt: new Date("2026-03-01T01:00:00Z") });
    const uploaded = await newDocument(recipientId, writer.id, { createdAt: new Date("2026-03-02T01:00:00Z") });
    const extracting = await newDocument(recipientId, writer.id, { status: "EXTRACTING", createdAt: new Date("2026-03-03T01:00:00Z") });
    await newDocument(recipientId, writer.id, { status: "EXTRACTED" });
    await newDocument(recipientId, writer.id, { status: "FAILED", originalDeletedAt: new Date() });
    const outside = await newRecipient([outsider.id]);
    const hidden = await newDocument(outside, outsider.id);

    const list = await get(`/visit-logs?recipientId=${recipientId}`, writer.token);
    expect(keysOf(list.body)).toEqual([extracting, uploaded, failed, draft]);
    expect(list.body.data[2]).toMatchObject({ kind: "DOCUMENT", status: "FAILED", failReason: "글자를 읽지 못했습니다." });
    expect(list.body.data[0]).toMatchObject({ kind: "DOCUMENT", failReason: null });
    expect(keysOf((await get("/visit-logs?limit=100", writer.token)).body)).not.toContain(hidden);
  });

  it("문서 줄은 상태·폼 입력으로 거르면 빠지고, PDF·기간(올린 날, 한국 날짜)으로는 거른다(#152)", async () => {
    const recipientId = await newRecipient([writer.id]);
    // 한국 시각으로는 3월 11일 새벽입니다.
    const document = await newDocument(recipientId, writer.id, { createdAt: new Date("2026-03-10T16:00:00Z") });
    const base = `/visit-logs?recipientId=${recipientId}`;
    expect(keysOf((await get(`${base}&source=PDF`, writer.token)).body)).toEqual([document]);
    expect(keysOf((await get(`${base}&source=FORM`, writer.token)).body)).toEqual([]);
    expect(keysOf((await get(`${base}&status=DRAFT`, writer.token)).body)).toEqual([]);
    expect(keysOf((await get(`${base}&from=2026-03-11&to=2026-03-11`, writer.token)).body)).toEqual([document]);
    expect(keysOf((await get(`${base}&to=2026-03-10`, writer.token)).body)).toEqual([]);
  });

  it("문서 줄은 생활지원사에게 자신이 올린 것만, 사회복지사에게 배정 대상자의 것이 모두 보인다(#152)", async () => {
    const recipientId = await newRecipient([writer.id, otherWriter.id, social.id]);
    const mine = await newDocument(recipientId, writer.id, { createdAt: new Date("2026-03-20T01:00:00Z") });
    const theirs = await newDocument(recipientId, otherWriter.id, { createdAt: new Date("2026-03-21T01:00:00Z") });
    const url = `/visit-logs?recipientId=${recipientId}`;
    expect(keysOf((await get(url, writer.token)).body)).toEqual([mine]);
    expect(keysOf((await get(url, social.token)).body)).toEqual([theirs, mine]);
  });

  it("관리자 목록에는 문서 줄이 없다(#152)", async () => {
    const recipientId = await newRecipient([writer.id]);
    await newDocument(recipientId, writer.id);
    const list = await get(`/visit-logs?recipientId=${recipientId}`, admin.token);
    expect(list.status).toBe(200);
    expect(list.body.data).toEqual([]);
  });

  it.each([1, 2, 3, 4])("문서와 기록이 섞여도 limit=%i 커서가 겹치거나 빠뜨리지 않는다(#152)", async (limit) => {
    const recipientId = await newRecipient([writer.id]);
    const expected: string[] = [];
    for (const day of [3, 2, 1]) expected.push(await newDocument(recipientId, writer.id, { createdAt: new Date(`2026-02-0${day}T01:00:00Z`) }));
    for (const day of [2, 1]) expected.push(await newLog(recipientId, writer.id, { visitDate: `2026-02-0${day}` }));
    const seen: string[] = [];
    let cursor: string | null | undefined;
    let pages = 0;
    do {
      const page = await get(`/visit-logs?recipientId=${recipientId}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, writer.token);
      expect(page.status).toBe(200);
      seen.push(...keysOf(page.body));
      cursor = page.body.meta?.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(seen).toEqual(expected);
    expect(pages).toBe(Math.ceil(expected.length / limit));
  });

  it("배정되지 않은 대상자의 기록 ID로 조회하면 403이고, 없는 ID는 404다", async () => {
    const recipientId = await newRecipient([outsider.id]);
    const id = await newLog(recipientId, outsider.id);
    const denied = await get(`/visit-logs/${id}`, writer.token);
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
    expect((await get(`/visit-logs/${randomUUID()}`, writer.token)).status).toBe(404);
  });

  it("작성자에게만 수정 권한이 보인다(기록을 열면 읽기 전용 응답)", async () => {
    const recipientId = await newRecipient([writer.id, otherWriter.id]);
    const id = await newLog(recipientId, writer.id, { visitDate: "2026-05-01" });
    expect((await get(`/visit-logs/${id}`, writer.token)).body.data.myPermissions.canEdit).toBe(true);
    expect((await get(`/visit-logs/${id}`, otherWriter.token)).body.data.myPermissions.canEdit).toBe(false);
  });

  describe("관리자", () => {
    it("목록은 모든 대상자의 기록이고, 메모·체온·혈압이 응답 어디에도 없으며 대상자마다 감사 로그가 한 줄 생긴다", async () => {
      const r1 = await newRecipient([writer.id]);
      const r2 = await newRecipient([outsider.id]);
      await newLog(r1, writer.id, { visitDate: "2026-04-01" });
      await newLog(r1, writer.id, { visitDate: "2026-04-02" });
      await newLog(r2, outsider.id, { visitDate: "2026-04-03" });
      const response = await app.inject({ method: "GET", url: `/api/v1/visit-logs?from=2026-04-01&to=2026-04-03&limit=100`, headers: { authorization: `Bearer ${admin.token}` } });
      expect(response.statusCode).toBe(200);
      const text = response.body;
      expect(text).not.toContain(SECRET_MEMO);
      for (const name of VISIT_LOG_ADMIN_HIDDEN_FIELD_NAMES) expect(text).not.toContain(`"${name}"`);
      const body = response.json<Body>();
      expect(body.data).toHaveLength(3);
      const audits = await db.select().from(auditLogs).where(eq(auditLogs.action, "ADMIN_VISIT_LOG_VIEWED"));
      const mine = audits.filter((row) => row.actorId === admin.id && (row.targetId === r1 || row.targetId === r2));
      expect(mine.map((row) => row.targetId).sort()).toEqual([r1, r2].sort());
      expect(mine.every((row) => row.targetType === "RECIPIENT")).toBe(true);
    });

    it("단건 조회는 허용 목록의 칸만 주고 감사 로그에 한 줄 남는다", async () => {
      const recipientId = await newRecipient([writer.id]);
      const id = await newLog(recipientId, writer.id, { visitDate: "2026-03-01", addressConfirmed: true });
      const before = (await db.select().from(auditLogs).where(eq(auditLogs.action, "ADMIN_VISIT_LOG_VIEWED"))).length;
      const response = await app.inject({ method: "GET", url: `/api/v1/visit-logs/${id}`, headers: { authorization: `Bearer ${admin.token}` } });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain(SECRET_MEMO);
      const data = VisitLogAdminDetail.parse(response.json<Body>().data);
      expect(data.isMasked).toBe(true);
      expect(data.fields).toMatchObject({ visitDate: "2026-03-01", health: "GOOD", addressConfirmed: true });
      for (const name of VISIT_LOG_ADMIN_HIDDEN_FIELD_NAMES) expect(Object.keys(data.fields)).not.toContain(name);
      expect(Object.keys(data)).not.toContain("myPermissions");
      const after = await db.select().from(auditLogs).where(eq(auditLogs.action, "ADMIN_VISIT_LOG_VIEWED"));
      expect(after.length).toBe(before + 1);
      const last = after.find((row) => (row.detail as { visitLogId?: string }).visitLogId === id);
      expect(last).toMatchObject({ actorId: admin.id, targetId: recipientId, targetType: "RECIPIENT" });
    });

    it("조회만 한다: 수정·취소·저장은 403이다", async () => {
      const recipientId = await newRecipient([writer.id]);
      const id = await newLog(recipientId, writer.id, { visitDate: "2026-02-01" });
      const patch = await app.inject({ method: "PATCH", url: `/api/v1/visit-logs/${id}`, headers: { authorization: `Bearer ${admin.token}` }, payload: { memo: "x" } });
      expect(patch.statusCode).toBe(403);
      const cancel = await app.inject({ method: "POST", url: `/api/v1/visit-logs/${id}/cancellation`, headers: { authorization: `Bearer ${admin.token}` } });
      expect(cancel.statusCode).toBe(403);
      const row = (await db.select().from(visitLogs).where(eq(visitLogs.id, id)))[0]!;
      expect(row.status).toBe("CONFIRMED");
    });

    it("결과가 없는 조회도 감사 로그에 한 줄 남는다", async () => {
      const before = (await db.select({ n: sql<number>`count(*)::int` }).from(auditLogs).where(eq(auditLogs.action, "ADMIN_VISIT_LOG_VIEWED")))[0]!.n;
      const response = await get("/visit-logs?from=1990-01-01&to=1990-01-02", admin.token);
      expect(response.status).toBe(200);
      expect(response.body.data).toEqual([]);
      const after = (await db.select({ n: sql<number>`count(*)::int` }).from(auditLogs).where(eq(auditLogs.action, "ADMIN_VISIT_LOG_VIEWED")))[0]!.n;
      expect(after).toBe(before + 1);
    });
  });

  // ── 관리자 민감 항목 펼치기 (#154) ─────────────────────────────────────
  describe("관리자 민감 항목 펼치기", () => {
    const REASON = "가상민원확인사유9c1e";
    const lines: string[] = [];
    let captured: FastifyInstance;

    beforeAll(async () => {
      const capturing = createLogger({ service: "test", level: "debug", write: (line) => void lines.push(line) });
      captured = await buildApp({ logger: capturing, checkDatabase: async () => undefined, visitLogs: { db, logger: capturing, backdateDays: 7, jwtSecret: SECRET } });
    });
    afterAll(async () => {
      await captured?.close();
    });

    async function expand(id: string, token: string | null, payload?: object) {
      const response = await captured.inject({
        method: "POST",
        url: `/api/v1/visit-logs/${id}/sensitive-views`,
        headers: token ? { authorization: `Bearer ${token}` } : {},
        ...(payload ? { payload } : {}),
      });
      return { status: response.statusCode, raw: response.body, body: response.json<Body>() };
    }
    const sensitiveAudits = async (visitLogId: string) =>
      (await db.select().from(auditLogs).where(and(eq(auditLogs.action, "ADMIN_VISIT_LOG_VIEWED"), eq(auditLogs.actorId, admin.id)))).filter(
        (row) => (row.detail as { via?: string; visitLogId?: string }).via === "SENSITIVE_VIEW" && (row.detail as { visitLogId?: string }).visitLogId === visitLogId,
      );

    it("사유가 없거나 비었거나 공백뿐이면 400이고, 담당자·보호자 토큰은 403, 토큰이 없으면 401이다", async () => {
      const recipientId = await newRecipient([writer.id, social.id]);
      const id = await newLog(recipientId, writer.id, { visitDate: "2026-01-11" });
      for (const payload of [undefined, {}, { reason: "" }, { reason: " \t " }]) {
        const res = await expand(id, admin.token, payload);
        expect(res.status).toBe(400);
        expect(res.body.error?.code).toBe("VALIDATION_FAILED");
      }
      for (const token of [writer.token, social.token, guardian.token]) {
        const res = await expand(id, token, { reason: REASON });
        expect(res.status).toBe(403);
        expect(res.raw).not.toContain(SECRET_MEMO);
      }
      expect((await expand(id, null, { reason: REASON })).status).toBe(401);
      expect(await sensitiveAudits(id)).toHaveLength(0);
    });

    it("사유를 넣으면 메모·체온·혈압이 돌아오고 사유가 든 감사 로그 한 줄이 남는다", async () => {
      const recipientId = await newRecipient([writer.id]);
      const id = await newLog(recipientId, writer.id, { visitDate: "2026-01-12" });
      const res = await expand(id, admin.token, { reason: REASON });
      expect(res.status).toBe(200);
      const data = VisitLogSensitiveView.parse(res.body.data);
      expect(data).toEqual({ visitLogId: id, recipientId, fields: { memo: SECRET_MEMO, temperatureC: 36.4, systolicBp: 124, diastolicBp: 78 }, isMasked: false });
      // 허용 목록 밖의 칸은 싣지 않는다(나머지는 관리자 상세로 읽음).
      expect(res.raw).not.toContain('"health"');
      const audits = await sensitiveAudits(id);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ targetId: recipientId, targetType: "RECIPIENT", result: "SUCCESS" });
      expect(audits[0]!.detail).toEqual({ via: "SENSITIVE_VIEW", reason: REASON, items: ["memo", "temperatureC", "systolicBp", "diastolicBp"], visitLogId: id });
      expect(JSON.stringify(audits[0]!.detail)).not.toContain(SECRET_MEMO);
    });

    it("없는 기록은 404이고 감사 로그가 없다", async () => {
      const missing = randomUUID();
      expect((await expand(missing, admin.token, { reason: REASON })).status).toBe(404);
      expect(await sensitiveAudits(missing)).toHaveLength(0);
    });

    it("감사 로그 저장을 막으면 펼치기가 실패하고 메모·수치가 돌아오지 않는다", async () => {
      const recipientId = await newRecipient([writer.id]);
      const id = await newLog(recipientId, writer.id, { visitDate: "2026-01-13" });
      await pool.query(`CREATE OR REPLACE FUNCTION test_block_sensitive_audit() RETURNS trigger AS $$
        BEGIN IF NEW.detail->>'via' = 'SENSITIVE_VIEW' THEN RAISE EXCEPTION 'blocked by test'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
      await pool.query("CREATE TRIGGER test_block_sensitive_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION test_block_sensitive_audit()");
      try {
        const res = await expand(id, admin.token, { reason: REASON });
        expect(res.status).toBe(500);
        expect(res.body.data).toBeUndefined();
        for (const text of [SECRET_MEMO, "36.4", "temperatureC"]) expect(res.raw).not.toContain(text);
      } finally {
        await pool.query("DROP TRIGGER IF EXISTS test_block_sensitive_audit ON audit_logs");
        await pool.query("DROP FUNCTION IF EXISTS test_block_sensitive_audit()");
      }
      expect(await sensitiveAudits(id)).toHaveLength(0);
      expect((await expand(id, admin.token, { reason: REASON })).status).toBe(200);
    });

    it("사유에 전화번호 모양이 있으면 400이고 값도 감사 로그도 없다", async () => {
      const recipientId = await newRecipient([writer.id]);
      const id = await newLog(recipientId, writer.id, { visitDate: "2026-01-14" });
      const res = await expand(id, admin.token, { reason: "보호자 010-1234-5678 요청" });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: "VALIDATION_FAILED", details: { fields: [{ field: "reason", reason: "PERSONAL_INFO" }] } });
      expect(res.raw).not.toContain(SECRET_MEMO);
      expect(await sensitiveAudits(id)).toHaveLength(0);
    });

    it("서버 로그에 사유와 펼친 내용이 없다", () => {
      // 위 시험들이 같은 앱(`captured`)으로 성공·실패·거부를 모두 지난 뒤의 로그입니다.
      expect(lines.length).toBeGreaterThan(0);
      const all = lines.join("\n");
      for (const text of [REASON, SECRET_MEMO, "010-1234-5678"]) expect(all).not.toContain(text);
    });
  });
});
