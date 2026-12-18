import { randomBytes, randomUUID } from "node:crypto";
import { VISIT_LOG_SCHEMA_VERSION } from "@ai-care/contracts";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox } from "@ai-care/shared/queue";
import { createVisitFlagHook, VISIT_FLAG_TEXT } from "@ai-care/shared/reports";
import { buildApp } from "../app.js";

// 이슈 #187 완료 조건 1~4를 실제 PostgreSQL로 확인합니다. `POST /visit-logs`·`PATCH /visit-logs/{id}`로 저장·수정하면
// 규칙 알림 자리(`createVisitFlagHook`)가 배정 사회복지사에게 `VISIT_FLAG`를 만드는지 봅니다. `TEST_DB_URL`이 있을 때만 돕니다.
// 사람·번호·주소는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");

const { agencies, notifications, recipientAssignments, recipients, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];

describe.skipIf(!TEST_DB_URL)("입력 기반 규칙 알림 VISIT_FLAG (#187)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  let today: string;
  let writer: { id: string; token: string };
  let social: { id: string; token: string };
  const logger = createLogger({ service: "test", write: () => undefined });

  async function makeUser(role: Role, name: string) {
    const [user] = await db
      .insert(users)
      .values({ loginId: `u-${randomUUID()}`, passwordHash: "argon2id$test", name, phoneEnc: "test-only", role, status: "ACTIVE", agencyId, termsVersion: "v1", termsAgreedAt: new Date() })
      .returning();
    const token = issueAccessToken({ userId: user!.id, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;
    return { id: user!.id, token };
  }

  /** 생활지원사와 사회복지사에게 배정한 새 대상자. 시험마다 새 대상자를 써서 날짜가 겹치지 않게 합니다. */
  async function newRecipient() {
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
    await db.insert(recipientAssignments).values([
      { recipientId: row!.id, userId: writer.id },
      { recipientId: row!.id, userId: social.id },
    ]);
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
    pool.on("error", () => {});
    await migrateUp(pool);
    db = drizzle(pool, { schema });
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    agencyId = agency!.id;
    writer = await makeUser("CARE_WORKER", "가상지원사A");
    social = await makeUser("SOCIAL_WORKER", "가상복지사");
    const result = await db.execute<{ today: string }>(sql`SELECT to_char((now() AT TIME ZONE 'Asia/Seoul')::date, 'YYYY-MM-DD') AS today`);
    today = result.rows[0]!.today;
    const outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger });
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      visitLogs: { db, logger, backdateDays: 7, jwtSecret: SECRET, onChanged: createVisitFlagHook({ db, outbox }) },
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

  async function call(method: "POST" | "PATCH", url: string, payload: object) {
    const response = await app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${writer.token}` }, payload });
    return { status: response.statusCode, body: response.json<{ data?: { visitLogId: string } }>() };
  }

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
    memo: "아침과 점심을 드심.",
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

  const missedBody = (recipientId: string, missedCallCount: number) =>
    phoneBody(recipientId, { health: null, mealStatus: null, mealCount: null, medication: null, emotion: null, memo: null, callResult: "MISSED", missedCallCount, voiceAbnormality: null });

  async function save(body: object) {
    const { status, body: res } = await call("POST", "/visit-logs", body);
    expect(status).toBe(201);
    return res.data!.visitLogId;
  }

  const flagsOf = (userId: string, visitLogId: string) =>
    db.select().from(notifications).where(and(eq(notifications.userId, userId), eq(notifications.type, "VISIT_FLAG"), eq(notifications.visitLogId, visitLogId)));

  it("정서 '위기 언급' 기록을 저장하면 배정 사회복지사에게 일반 채널 VISIT_FLAG가 간다(작성자에게는 없음)", async () => {
    const visitLogId = await save(visitBody(await newRecipient(), { emotion: "CRISIS_MENTION" }));
    expect(await flagsOf(social.id, visitLogId)).toMatchObject([{ channel: "GENERAL", status: "QUEUED", body: VISIT_FLAG_TEXT.CRISIS_MENTION }]);
    expect(await flagsOf(writer.id, visitLogId)).toEqual([]);
  });

  it("미수신 횟수 2를 저장하면 '미수신 2회, 방문 전환 검토' 알림이 가고, 1이면 없다", async () => {
    const two = await save(missedBody(await newRecipient(), 2));
    expect(await flagsOf(social.id, two)).toMatchObject([{ body: "미수신 2회, 방문 전환 검토" }]);
    const one = await save(missedBody(await newRecipient(), 1));
    expect(await flagsOf(social.id, one)).toEqual([]);
  });

  it("음성 이상(발음 어눌·반응 지연·기타) 기록이면 '방문 전환 검토' 알림이 간다", async () => {
    for (const voiceAbnormality of ["SLURRED", "DELAYED", "OTHER"]) {
      const visitLogId = await save(phoneBody(await newRecipient(), { voiceAbnormality }));
      expect(await flagsOf(social.id, visitLogId)).toMatchObject([{ body: "방문 전환 검토" }]);
    }
  });

  it("규칙에 맞지 않는 기록(안정·우울·고독, 음성 이상 없음)은 알림이 없다", async () => {
    for (const body of [visitBody(await newRecipient()), visitBody(await newRecipient(), { emotion: "DEPRESSED_LONELY" }), phoneBody(await newRecipient())]) {
      const visitLogId = await save(body);
      expect(await flagsOf(social.id, visitLogId)).toEqual([]);
    }
  });

  it("확정 기록을 고쳐 위기 언급이 되면 한 번 알리고, 다시 고쳐도 두 번 보내지 않는다", async () => {
    const visitLogId = await save(visitBody(await newRecipient()));
    expect(await flagsOf(social.id, visitLogId)).toEqual([]);
    expect((await call("PATCH", `/visit-logs/${visitLogId}`, { emotion: "CRISIS_MENTION" })).status).toBe(200);
    expect(await flagsOf(social.id, visitLogId)).toHaveLength(1);
    expect((await call("PATCH", `/visit-logs/${visitLogId}`, { memo: "다시 확인함." })).status).toBe(200);
    expect(await flagsOf(social.id, visitLogId)).toHaveLength(1);
  });
});
