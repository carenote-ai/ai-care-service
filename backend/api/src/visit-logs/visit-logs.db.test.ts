import { randomBytes, randomUUID } from "node:crypto";
import { idempotencyKey, VISIT_LOG_SCHEMA_VERSION, VisitLogInput } from "@ai-care/contracts";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger, issueAccessToken, loadConfig, type Logger } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createMockLlm } from "@ai-care/shared/documents";
import { createEnvelope, processQueueMessage } from "@ai-care/shared/queue";
import { createDailyReportHandler, mockDailyReportResponder, type VisitLogChange } from "@ai-care/shared/reports";
import { buildApp } from "../app.js";

// 이슈 #114 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 실행마다 임시 DB를 만들고 끝나면 지웁니다. 사람·번호·주소는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");

const { agencies, auditLogs, recipientAssignments, recipients, reports, users, visitLogs } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: any; traceId: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** 날짜 `YYYY-MM-DD`에서 `days`일 뺀 날짜. */
const minusDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

describe.skipIf(!TEST_DB_URL)("안부확인 정의·저장·중복·수정·취소 (#114)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  let today: string;
  let writer: { id: string; token: string };
  let otherWriter: { id: string; token: string };
  let social: { id: string; token: string };
  let outsider: { id: string; token: string };
  let guardian: { id: string; token: string };
  const changes: VisitLogChange[] = [];
  const logLines: string[] = [];
  const logger: Logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });

  const tokenOf = (userId: string, role: Role) => issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role, name: string) {
    const [user] = await db
      .insert(users)
      .values({ loginId: `u-${randomUUID()}`, passwordHash: "argon2id$test", name, phoneEnc: "test-only", role, status: "ACTIVE", agencyId, termsVersion: "v1", termsAgreedAt: new Date() })
      .returning();
    return { id: user!.id, token: tokenOf(user!.id, role) };
  }

  /** 대상자 하나를 만들고 생활지원사 둘·사회복지사에게 배정합니다. 시험마다 새 대상자를 써서 날짜가 겹치지 않게 합니다. */
  async function newRecipient(assign = true) {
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
    if (assign) {
      await db.insert(recipientAssignments).values([
        { recipientId: row!.id, userId: writer.id },
        { recipientId: row!.id, userId: otherWriter.id },
        { recipientId: row!.id, userId: social.id },
      ]);
    } else {
      await db.insert(recipientAssignments).values({ recipientId: row!.id, userId: outsider.id });
    }
    return row!.id;
  }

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
    writer = await makeUser("CARE_WORKER", "가상지원사A");
    otherWriter = await makeUser("CARE_WORKER", "가상지원사B");
    social = await makeUser("SOCIAL_WORKER", "가상복지사");
    outsider = await makeUser("CARE_WORKER", "가상지원사C");
    guardian = await makeUser("GUARDIAN", "가상보호자");
    const result = await db.execute<{ today: string }>(sql`SELECT to_char((now() AT TIME ZONE 'Asia/Seoul')::date, 'YYYY-MM-DD') AS today`);
    today = result.rows[0]!.today;
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      visitLogs: { db, logger, backdateDays: 7, jwtSecret: SECRET, onChanged: async (change) => void changes.push(change) },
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

  // ── 호출 도우미 ─────────────────────────────────────────────────────────

  async function call(method: "GET" | "POST" | "PATCH", url: string, token: string, payload?: unknown) {
    const response = await app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, ...(payload === undefined ? {} : { payload: payload as object }) });
    return { status: response.statusCode, body: response.json<Body>() };
  }

  /** 06장 3-6 예시와 같은 방문 기록 본문. */
  const visitBody = (recipientId: string, overrides: Record<string, unknown> = {}) => ({
    recipientId,
    schemaVersion: VISIT_LOG_SCHEMA_VERSION,
    visitDate: today,
    startTime: "10:05",
    endTime: "10:40",
    serviceType: "VISIT",
    health: "GOOD",
    mealStatus: "CONFIRMED",
    mealCount: 2,
    medication: "TAKEN",
    emotion: "STABLE",
    specialNote: "NONE",
    memo: "아침과 점심을 드셨고 약도 드신 것을 약통으로 확인함.",
    temperatureC: 36.4,
    systolicBp: 124,
    diastolicBp: 78,
    fallRiskEnv: "OK",
    fireHeating: "OK",
    cameraStatus: "OK",
    callResult: null,
    missedCallCount: null,
    voiceAbnormality: null,
    addressConfirmed: true,
    duplicateResolution: null,
    ...overrides,
  });

  const phoneBody = (recipientId: string, overrides: Record<string, unknown> = {}) =>
    visitBody(recipientId, {
      serviceType: "PHONE",
      startTime: "15:00",
      endTime: "15:10",
      temperatureC: null,
      systolicBp: null,
      diastolicBp: null,
      fallRiskEnv: null,
      fireHeating: null,
      cameraStatus: null,
      callResult: "ANSWERED",
      voiceAbnormality: "NONE",
      ...overrides,
    });

  const save = (token: string, body: unknown) => call("POST", "/visit-logs", token, body);
  const rowOf = async (id: string) => (await db.select().from(visitLogs).where(eq(visitLogs.id, id)))[0];
  /** 일일 리포트(#116)가 읽는 것과 같은 "그 날짜의 확정 기록" 조회. */
  const confirmedOn = (recipientId: string, date: string) =>
    db.select().from(visitLogs).where(and(eq(visitLogs.recipientId, recipientId), eq(visitLogs.visitDate, date), eq(visitLogs.status, "CONFIRMED")));

  // ── 정의 ──────────────────────────────────────────────────────────────

  it("GET /visit-log-schema는 contracts 정의의 버전과 모든 칸을 주고, 저장한 기록에 정의 버전이 남는다", async () => {
    const { status, body } = await call("GET", "/visit-log-schema", writer.token);
    expect(status).toBe(200);
    expect(body.data.schemaVersion).toBe(VISIT_LOG_SCHEMA_VERSION);
    // 정의(VisitLogInput)의 칸이 그대로 응답과 서버 검증에 쓰입니다. 정의에 칸을 더하면 둘 다에 나타납니다.
    expect(body.data.fields.map((f: { name: string }) => f.name)).toEqual(Object.keys(VisitLogInput.shape));
    expect(Object.keys(body.data.jsonSchema.properties)).toEqual(Object.keys(VisitLogInput.shape));
    expect((await call("GET", "/visit-log-schema", social.token)).status).toBe(200);
    expect((await call("GET", "/visit-log-schema", guardian.token)).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");

    const recipientId = await newRecipient();
    const saved = await save(writer.token, visitBody(recipientId));
    expect(saved.status).toBe(201);
    expect((await rowOf(saved.body.data.visitLogId))?.schemaVersion).toBe(VISIT_LOG_SCHEMA_VERSION);
  });

  it("정의에 있는 칸을 빼고 보내면 서버 검증이 그 칸 이름으로 400을 준다(정의 = 서버 검증)", async () => {
    const recipientId = await newRecipient();
    for (const field of Object.keys(VisitLogInput.shape).filter((name) => name !== "addressConfirmed")) {
      const body = visitBody(recipientId) as Record<string, unknown>;
      delete body[field];
      const res = await save(writer.token, body);
      expect(res.status, field).toBe(400);
      expect(res.body.error?.details.fields.map((f: { field: string }) => f.field), field).toContain(field);
    }
    expect(await confirmedOn(recipientId, today)).toHaveLength(0);
  });

  // ── 저장과 검증 ─────────────────────────────────────────────────────────

  it("저장하면 201과 CONFIRMED, 응답 칸은 허용 목록뿐이다", async () => {
    const recipientId = await newRecipient();
    const { status, body } = await save(writer.token, visitBody(recipientId));
    expect(status).toBe(201);
    expect(Object.keys(body.data).sort()).toEqual(["confirmedAt", "discardedVisitLogId", "duplicateResolution", "status", "supersededVisitLogId", "visitLogId"]);
    expect(body.data).toMatchObject({ status: "CONFIRMED", duplicateResolution: null, supersededVisitLogId: null, discardedVisitLogId: null });
    const row = await rowOf(body.data.visitLogId);
    expect(row).toMatchObject({ status: "CONFIRMED", source: "FORM", careWorkerId: writer.id, visitDate: today, startTime: "10:05:00", memo: expect.any(String) });
    expect(changes.at(-1)).toMatchObject({ kind: "CREATED", visitLogId: body.data.visitLogId, recipientId, visitDate: today });
  });

  it("필수 항목이 빠지면 400과 필드별 사유가 오고, 건강 '이상'인데 메모가 없으면 저장되지 않는다", async () => {
    const recipientId = await newRecipient();
    const missing = await save(writer.token, visitBody(recipientId, { health: null, endTime: null, mealCount: null }));
    expect(missing.status).toBe(400);
    expect(missing.body.error?.code).toBe("VALIDATION_FAILED");
    expect(missing.body.error?.details.fields).toEqual(
      expect.arrayContaining([
        { field: "endTime", reason: "REQUIRED" },
        { field: "health", reason: "REQUIRED" },
        { field: "mealCount", reason: "REQUIRED" },
      ]),
    );
    const noMemo = await save(writer.token, visitBody(recipientId, { health: "ABNORMAL", memo: null }));
    expect(noMemo.status).toBe(400);
    expect(noMemo.body.error?.details.fields).toEqual([{ field: "memo", reason: "MEMO_REQUIRED" }]);
    const longMemo = await save(writer.token, visitBody(recipientId, { memo: "가".repeat(301) }));
    expect(longMemo.status).toBe(400);
    expect(await confirmedOn(recipientId, today)).toHaveLength(0);
    // 입력값 자체는 오류에 싣지 않습니다.
    expect(JSON.stringify(noMemo.body)).not.toContain("약통");
  });

  it("전화 미수신 기록은 건강·식사·복약·정서 없이 저장되고, 식사를 거르면 끼니 수는 0이다", async () => {
    const recipientId = await newRecipient();
    const missed = await save(
      writer.token,
      phoneBody(recipientId, { health: null, mealStatus: null, mealCount: null, medication: null, emotion: null, memo: null, callResult: "MISSED", missedCallCount: 3, voiceAbnormality: null }),
    );
    expect(missed.status).toBe(201);
    expect(await rowOf(missed.body.data.visitLogId)).toMatchObject({ health: null, mealStatus: null, medication: null, emotion: null, callResult: "MISSED", missedCallCount: 3 });

    const other = await newRecipient();
    expect((await save(writer.token, phoneBody(other, { callResult: "MISSED", missedCallCount: null }))).body.error?.details.fields).toEqual([{ field: "missedCallCount", reason: "REQUIRED" }]);
    expect((await save(writer.token, phoneBody(other, { callResult: null }))).body.error?.details.fields).toEqual([{ field: "callResult", reason: "REQUIRED" }]);
    expect((await save(writer.token, visitBody(other, { callResult: "ANSWERED" }))).body.error?.details.fields).toEqual([{ field: "callResult", reason: "NOT_FOR_SERVICE_TYPE" }]);
    const skipped = await save(writer.token, visitBody(other, { mealStatus: "SKIPPED", mealCount: null }));
    expect(skipped.status).toBe(201);
    expect((await rowOf(skipped.body.data.visitLogId))?.mealCount).toBe(0);
  });

  it("지난 날짜는 7일 전까지, 앞날은 받지 않는다(DB 시각 기준)", async () => {
    const recipientId = await newRecipient();
    expect((await save(writer.token, visitBody(recipientId, { visitDate: minusDays(today, 7) }))).status).toBe(201);
    for (const visitDate of [minusDays(today, 8), minusDays(today, -1)]) {
      const res = await save(writer.token, visitBody(recipientId, { visitDate }));
      expect(res.status, visitDate).toBe(400);
      expect(res.body.error?.details.fields).toEqual([{ field: "visitDate", reason: "DATE_OUT_OF_RANGE" }]);
    }
  });

  it("소급 기간은 설정 값을 따른다: 3일이면 서버 날짜 검사와 정의 조회 응답 backdateDays가 함께 바뀐다(#398)", async () => {
    const short = await buildApp({ logger, checkDatabase: async () => undefined, visitLogs: { db, logger, backdateDays: 3, jwtSecret: SECRET } });
    try {
      const send = (method: "GET" | "POST", url: string, payload?: unknown) =>
        short.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${writer.token}` }, ...(payload === undefined ? {} : { payload: payload as object }) });
      expect((await send("GET", "/visit-log-schema")).json<{ data: { rules: { backdateDays: number } } }>().data.rules.backdateDays).toBe(3);
      const recipientId = await newRecipient();
      expect((await send("POST", "/visit-logs", visitBody(recipientId, { visitDate: minusDays(today, 3) }))).statusCode).toBe(201);
      const res = await send("POST", "/visit-logs", visitBody(recipientId, { visitDate: minusDays(today, 4) }));
      expect(res.statusCode).toBe(400);
      expect(res.json<Body>().error?.details.fields).toEqual([{ field: "visitDate", reason: "DATE_OUT_OF_RANGE" }]);
    } finally {
      await short.close();
    }
  });

  // ── 권한 ──────────────────────────────────────────────────────────────

  it("배정되지 않은 대상자로 저장하거나 그 대상자의 기록을 조회하면 403이다", async () => {
    const assigned = await newRecipient();
    const notMine = await newRecipient(false);
    expect((await save(writer.token, visitBody(notMine))).body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
    expect((await save(writer.token, visitBody(notMine))).status).toBe(403);
    expect(await confirmedOn(notMine, today)).toHaveLength(0);

    const saved = await save(writer.token, visitBody(assigned));
    const id = saved.body.data.visitLogId as string;
    const asOutsider = await call("GET", `/visit-logs/${id}`, outsider.token);
    expect(asOutsider.status).toBe(403);
    expect(asOutsider.body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
    expect((await call("GET", `/visit-logs/${id}`, guardian.token)).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
    expect((await save(social.token, visitBody(assigned))).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
    expect((await call("GET", `/visit-logs/${randomUUID()}`, writer.token)).status).toBe(404);
  });

  it("GET /visit-logs/{id}는 배정된 담당자에게 기록과 myPermissions.canEdit(작성자만 참)을 준다", async () => {
    const recipientId = await newRecipient();
    const saved = await save(writer.token, visitBody(recipientId, { addressConfirmed: null }));
    const id = saved.body.data.visitLogId as string;
    const mine = await call("GET", `/visit-logs/${id}`, writer.token);
    expect(mine.status).toBe(200);
    expect(Object.keys(mine.body.data).sort()).toEqual(
      ["careWorkerId", "confirmedAt", "createdAt", "documentId", "fields", "myPermissions", "recipientId", "schemaVersion", "source", "status", "supersededById", "updatedAt", "visitLogId"].sort(),
    );
    expect(Object.keys(mine.body.data.fields)).toEqual(Object.keys(VisitLogInput.shape));
    expect(mine.body.data).toMatchObject({ visitLogId: id, status: "CONFIRMED", source: "FORM", myPermissions: { canEdit: true } });
    expect(mine.body.data.fields).toMatchObject({ visitDate: today, startTime: "10:05", endTime: "10:40", addressConfirmed: null });
    // 응답에 개인정보 칸(이름·주소·전화)이 없습니다.
    expect(JSON.stringify(mine.body.data)).not.toMatch(/가상대상자|가상지원사|가상동|test-only/);
    expect((await call("GET", `/visit-logs/${id}`, otherWriter.token)).body.data.myPermissions).toEqual({ canEdit: false });
    expect((await call("GET", `/visit-logs/${id}`, social.token)).body.data.myPermissions).toEqual({ canEdit: false });
  });

  // ── 중복 ──────────────────────────────────────────────────────────────

  it("같은 대상자·같은 날짜의 확정 기록이 있으면 409 VISIT_LOG_DUPLICATE와 기존 기록 ID가 온다", async () => {
    const recipientId = await newRecipient();
    const first = await save(writer.token, visitBody(recipientId));
    const dup = await save(otherWriter.token, phoneBody(recipientId));
    expect(dup.status).toBe(409);
    expect(dup.body.error?.code).toBe("VISIT_LOG_DUPLICATE");
    expect(dup.body.error?.details).toEqual({ existingVisitLogId: first.body.data.visitLogId });
    expect(await confirmedOn(recipientId, today)).toHaveLength(1);
    // 다른 날짜는 중복이 아닙니다.
    expect((await save(writer.token, visitBody(recipientId, { visitDate: minusDays(today, 1) }))).status).toBe(201);
  });

  it("KEEP_EXISTING은 새 기록을 저장하지 않는다", async () => {
    const recipientId = await newRecipient();
    const first = await save(writer.token, visitBody(recipientId));
    const before = await db.select().from(visitLogs).where(eq(visitLogs.recipientId, recipientId));
    const kept = await save(writer.token, phoneBody(recipientId, { duplicateResolution: "KEEP_EXISTING" }));
    expect(kept.status).toBe(200);
    expect(kept.body.data).toMatchObject({ visitLogId: first.body.data.visitLogId, status: "CONFIRMED", duplicateResolution: "KEEP_EXISTING", supersededVisitLogId: null });
    const after = await db.select().from(visitLogs).where(eq(visitLogs.recipientId, recipientId));
    expect(after).toHaveLength(before.length);
  });

  it("REPLACE는 기존 기록을 SUPERSEDED로 바꾸고 지우지 않으며, 일일 리포트에는 새 기록만 들어간다", async () => {
    const recipientId = await newRecipient();
    const first = await save(writer.token, visitBody(recipientId));
    const oldId = first.body.data.visitLogId as string;
    const replaced = await save(writer.token, phoneBody(recipientId, { duplicateResolution: "REPLACE" }));
    expect(replaced.status).toBe(201);
    const newId = replaced.body.data.visitLogId as string;
    expect(replaced.body.data).toMatchObject({ duplicateResolution: "REPLACE", supersededVisitLogId: oldId });
    expect(await rowOf(oldId)).toMatchObject({ status: "SUPERSEDED", supersededById: newId });
    expect((await confirmedOn(recipientId, today)).map((r) => r.id)).toEqual([newId]);
    expect(changes.filter((c) => c.visitLogId === oldId).map((c) => c.kind)).toEqual(["CREATED", "SUPERSEDED"]);

    const report = await runDailyReport(recipientId, today);
    expect(report.visitLogs.map((v) => v.visitLogId)).toEqual([newId]);
  });

  it("KEEP_BOTH는 두 기록이 모두 확정으로 남아 그 날짜의 확정 기록 조회와 일일 리포트가 둘 다 돌려준다", async () => {
    const recipientId = await newRecipient();
    const visit = await save(writer.token, visitBody(recipientId));
    const phone = await save(writer.token, phoneBody(recipientId, { duplicateResolution: "KEEP_BOTH" }));
    expect(phone.status).toBe(201);
    expect(phone.body.data).toMatchObject({ duplicateResolution: "KEEP_BOTH", supersededVisitLogId: null });
    const ids = [visit.body.data.visitLogId, phone.body.data.visitLogId].sort();
    expect((await confirmedOn(recipientId, today)).map((r) => r.id).sort()).toEqual(ids);

    const report = await runDailyReport(recipientId, today);
    expect(report.visitLogs.map((v) => v.visitLogId).sort()).toEqual(ids);

    // 세 번째는 다시 409이고, 기존 기록은 가장 최근 확정 기록입니다.
    const third = await save(writer.token, visitBody(recipientId));
    expect(third.body.error?.details).toEqual({ existingVisitLogId: phone.body.data.visitLogId });
  });

  it("같은 날짜를 동시에 두 번 저장해도 하나만 저장되고 다른 하나는 409다", async () => {
    const recipientId = await newRecipient();
    const results = await Promise.all([save(writer.token, visitBody(recipientId)), save(otherWriter.token, phoneBody(recipientId))]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await confirmedOn(recipientId, today)).toHaveLength(1);
  });

  // ── 수정·취소 ───────────────────────────────────────────────────────────

  it("수정은 작성자만 하고, 고친 뒤 전체를 다시 검사하며, 감사 로그에 바꾼 칸 이름만 남긴다", async () => {
    const recipientId = await newRecipient();
    const id = (await save(writer.token, visitBody(recipientId))).body.data.visitLogId as string;

    expect((await call("PATCH", `/visit-logs/${id}`, otherWriter.token, { memo: "고침" })).status).toBe(403);
    expect((await call("PATCH", `/visit-logs/${id}`, social.token, { memo: "고침" })).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
    const invalid = await call("PATCH", `/visit-logs/${id}`, writer.token, { health: "ABNORMAL", memo: null });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error?.details.fields).toEqual([{ field: "memo", reason: "MEMO_REQUIRED" }]);
    const moveDate = await call("PATCH", `/visit-logs/${id}`, writer.token, { visitDate: minusDays(today, 1) });
    expect(moveDate.body.error?.details.fields).toEqual([{ field: "visitDate", reason: "NOT_EDITABLE" }]);

    const ok = await call("PATCH", `/visit-logs/${id}`, writer.token, { health: "ABNORMAL", memo: "어지럼증을 말씀하셔서 쉬시도록 함." });
    expect(ok.status).toBe(200);
    expect(ok.body.data.fields).toMatchObject({ health: "ABNORMAL", memo: "어지럼증을 말씀하셔서 쉬시도록 함." });
    const audits = await db.select().from(auditLogs).where(eq(auditLogs.action, "VISIT_LOG_EDITED"));
    const audit = audits.find((row) => (row.detail as { visitLogId?: string }).visitLogId === id);
    expect(audit).toMatchObject({ actorType: "USER", actorId: writer.id, targetType: "RECIPIENT", targetId: recipientId, result: "SUCCESS" });
    expect((audit?.detail as { changedFields: string[] }).changedFields.sort()).toEqual(["health", "memo"]);
    expect(JSON.stringify(audit?.detail)).not.toContain("어지럼증");
    expect(changes.at(-1)).toMatchObject({ kind: "UPDATED", visitLogId: id });
  });

  it("그 날짜의 일일 리포트가 승인되면 수정·취소가 409이고 canEdit이 거짓이다", async () => {
    const recipientId = await newRecipient();
    const id = (await save(writer.token, visitBody(recipientId))).body.data.visitLogId as string;
    const [report] = await db.insert(reports).values({ type: "DAILY", recipientId, reportDate: today, status: "PENDING_REVIEW", isTest: true }).returning();
    expect((await call("GET", `/visit-logs/${id}`, writer.token)).body.data.myPermissions).toEqual({ canEdit: true });

    await db.update(reports).set({ status: "APPROVED" }).where(eq(reports.id, report!.id));
    expect((await call("GET", `/visit-logs/${id}`, writer.token)).body.data.myPermissions).toEqual({ canEdit: false });
    const patch = await call("PATCH", `/visit-logs/${id}`, writer.token, { memo: "고침" });
    expect(patch.status).toBe(409);
    expect(patch.body.error?.details).toMatchObject({ reason: "REPORT_APPROVED" });
    expect((await call("POST", `/visit-logs/${id}/cancellation`, writer.token)).status).toBe(409);
    expect((await rowOf(id))?.status).toBe("CONFIRMED");
  });

  it("취소는 작성자만 하고 CANCELLED로 남기며 지우지 않는다. 취소 뒤에는 같은 날짜를 다시 저장할 수 있다", async () => {
    const recipientId = await newRecipient();
    const id = (await save(writer.token, visitBody(recipientId))).body.data.visitLogId as string;
    expect((await call("POST", `/visit-logs/${id}/cancellation`, otherWriter.token)).status).toBe(403);
    const cancelled = await call("POST", `/visit-logs/${id}/cancellation`, writer.token);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data).toEqual({ visitLogId: id, status: "CANCELLED" });
    expect((await rowOf(id))?.status).toBe("CANCELLED");
    expect((await call("POST", `/visit-logs/${id}/cancellation`, writer.token)).status).toBe(409);
    expect((await call("GET", `/visit-logs/${id}`, writer.token)).body.data.myPermissions).toEqual({ canEdit: false });
    const audits = await db.select().from(auditLogs).where(eq(auditLogs.action, "VISIT_LOG_CANCELLED"));
    expect(audits.some((row) => (row.detail as { visitLogId?: string }).visitLogId === id)).toBe(true);
    expect(changes.at(-1)).toMatchObject({ kind: "CANCELLED", visitLogId: id });
    expect((await save(writer.token, visitBody(recipientId))).status).toBe(201);
  });

  // ── 주소 확인 ───────────────────────────────────────────────────────────

  it("주소 확인 '아니오'로 저장하면 대상자에 '주소 확인 필요' 시각을 채운다", async () => {
    const recipientId = await newRecipient();
    const flag = async () => (await db.select({ at: recipients.addressCheckRequiredAt }).from(recipients).where(eq(recipients.id, recipientId)))[0]?.at;
    await save(writer.token, visitBody(recipientId, { addressConfirmed: true }));
    expect(await flag()).toBeNull();
    await save(writer.token, visitBody(recipientId, { visitDate: minusDays(today, 1), addressConfirmed: false }));
    expect(await flag()).toBeInstanceOf(Date);
  });

  // ── PDF 확인 완료도 같은 중복 처리 ────────────────────────────────────────

  async function draftOf(recipientId: string, overrides: Partial<typeof visitLogs.$inferInsert> = {}) {
    const [row] = await db
      .insert(visitLogs)
      .values({
        recipientId,
        careWorkerId: writer.id,
        schemaVersion: VISIT_LOG_SCHEMA_VERSION,
        status: "DRAFT",
        source: "PDF",
        visitDate: today,
        startTime: "11:00",
        endTime: "11:30",
        serviceType: "VISIT",
        health: "GOOD",
        mealStatus: "SKIPPED",
        medication: "TAKEN",
        emotion: "STABLE",
        specialNote: "NONE",
        ...overrides,
      })
      .returning();
    return row!.id;
  }
  const confirm = (id: string, body?: unknown) => call("POST", `/visit-logs/${id}/confirmation`, writer.token, body);

  it("PDF 확인 완료도 같은 날짜 확정 기록이 있으면 409이고, KEEP_EXISTING이면 초안을 CANCELLED로 둔다", async () => {
    const recipientId = await newRecipient();
    const existing = (await save(writer.token, visitBody(recipientId))).body.data.visitLogId as string;
    const draft = await draftOf(recipientId);
    const dup = await confirm(draft);
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatchObject({ code: "VISIT_LOG_DUPLICATE", details: { existingVisitLogId: existing } });
    expect((await rowOf(draft))?.status).toBe("DRAFT");

    const kept = await confirm(draft, { duplicateResolution: "KEEP_EXISTING" });
    expect(kept.status).toBe(200);
    expect(kept.body.data).toMatchObject({ visitLogId: existing, duplicateResolution: "KEEP_EXISTING", discardedVisitLogId: draft });
    expect((await rowOf(draft))?.status).toBe("CANCELLED");
    expect((await confirmedOn(recipientId, today)).map((r) => r.id)).toEqual([existing]);
    // 취소 API처럼 초안 취소를 감사 로그에 남깁니다.
    const audits = await db.select().from(auditLogs).where(eq(auditLogs.action, "VISIT_LOG_CANCELLED"));
    const audit = audits.find((row) => (row.detail as { visitLogId?: string }).visitLogId === draft);
    expect(audit).toMatchObject({ actorId: writer.id, targetId: recipientId, result: "SUCCESS" });
    expect(audit?.detail).toMatchObject({ duplicateResolution: "KEEP_EXISTING", existingVisitLogId: existing });
  });

  it("PDF 추출이 제공 형태 밖 칸(화면에서 숨긴 칸)을 채웠어도 확인 완료는 400이 아니고, 그 칸을 비워 확정한다", async () => {
    const recipientId = await newRecipient();
    // 방문 기록인데 LLM이 전화 전용 칸을 채운 경우. CW-031은 이 칸을 숨겨 사람이 고칠 수 없습니다.
    const extracted = { voiceAbnormality: "NONE", callResult: "ANSWERED" };
    const visitDraft = await draftOf(recipientId, { ...extracted, extractedValues: extracted });
    const done = await confirm(visitDraft);
    expect(done.status).toBe(200);
    expect(await rowOf(visitDraft)).toMatchObject({ status: "CONFIRMED", voiceAbnormality: null, callResult: null, extractedValues: extracted });

    // 전화 기록에 방문 전용 칸이 채워진 경우도 같습니다.
    const phoneDraft = await draftOf(recipientId, { visitDate: minusDays(today, 1), serviceType: "PHONE", callResult: "ANSWERED", temperatureC: 36.5, cameraStatus: "OK" });
    expect((await confirm(phoneDraft)).status).toBe(200);
    expect(await rowOf(phoneDraft)).toMatchObject({ status: "CONFIRMED", callResult: "ANSWERED", temperatureC: null, cameraStatus: null });
  });

  it("PDF 확인 완료의 REPLACE·KEEP_BOTH도 폼 저장과 같고, 식사를 거르면 끼니 수 0으로 확정한다", async () => {
    const recipientId = await newRecipient();
    const existing = (await save(writer.token, visitBody(recipientId))).body.data.visitLogId as string;
    const replacing = await draftOf(recipientId);
    const replaced = await confirm(replacing, { duplicateResolution: "REPLACE" });
    expect(replaced.body.data).toMatchObject({ visitLogId: replacing, duplicateResolution: "REPLACE", supersededVisitLogId: existing });
    expect(await rowOf(existing)).toMatchObject({ status: "SUPERSEDED", supersededById: replacing });
    expect(await rowOf(replacing)).toMatchObject({ status: "CONFIRMED", mealCount: 0 });

    const both = await draftOf(recipientId, { serviceType: "PHONE", callResult: "ANSWERED" });
    expect((await confirm(both, { duplicateResolution: "KEEP_BOTH" })).status).toBe(200);
    expect((await confirmedOn(recipientId, today)).map((r) => r.id).sort()).toEqual([replacing, both].sort());
  });

  it("확인 전 추출 초안은 작성자가 형식만 맞추어 고칠 수 있고 취소(추출 결과 버리기)할 수 있다", async () => {
    const recipientId = await newRecipient();
    const draft = await draftOf(recipientId, { health: null });
    const patched = await call("PATCH", `/visit-logs/${draft}`, writer.token, { emotion: null });
    expect(patched.status).toBe(200);
    expect(patched.body.data).toMatchObject({ status: "DRAFT", source: "PDF", myPermissions: { canEdit: true } });
    expect((await call("POST", `/visit-logs/${draft}/cancellation`, writer.token)).body.data).toEqual({ visitLogId: draft, status: "CANCELLED" });
  });

  it("로그에 메모·이름 같은 개인정보가 남지 않는다", () => {
    const text = logLines.join("\n");
    expect(text).not.toMatch(/약통|어지럼증|가상대상자|가상지원사/);
  });

  /** 일일 리포트 처리기(#116, 바꾸지 않음)를 돌려 그 날짜 보고서 본문의 안부확인 목록을 돌려줍니다. */
  async function runDailyReport(recipientId: string, date: string) {
    const llm = createMockLlm({ DAILY_REPORT: mockDailyReportResponder });
    const handler = createDailyReportHandler({ db, llm, generateRetryCount: config.report.generate_retry_count, logger });
    const message = createEnvelope({
      type: "REPORT_GENERATE",
      idempotencyKey: idempotencyKey.reportGenerateDaily(recipientId, date, 1),
      traceId: "trace-114",
      payload: { reportType: "DAILY", recipientId, date, revision: 1 },
    });
    const result = await processQueueMessage(
      { db, sqs: { delete: async () => undefined }, queue: "REPORT", handler, logger },
      { sqsMessageId: randomUUID(), receiptHandle: "h", body: JSON.stringify(message), receiveCount: 1 },
    );
    expect(result).toBe("PROCESSED");
    const [row] = await db.select().from(reports).where(and(eq(reports.recipientId, recipientId), eq(reports.reportDate, date)));
    return row!.content as { visitLogs: { visitLogId: string }[] };
  }
});
