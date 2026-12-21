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
import { buildApp } from "../app.js";

// 이슈 #895: 승인된 날짜의 안부확인 기록이 어떤 저장 경로로도 바뀌지 않고, 승인과 기록 변경이 겹쳐도 어긋나지 않는지 실제 PostgreSQL로 확인합니다.
// `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md). 사람·번호·주소는 모두 가상 값입니다. SQS로는 보내지 않습니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");

const { agencies, recipientAssignments, recipients, reports, users, visitLogs } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: any; traceId: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!TEST_DB_URL)("승인된 날짜의 안부확인 기록 고정 (#895)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  let today: string;
  let writer: { id: string; token: string };
  let social: { id: string; token: string };
  const logger = createLogger({ service: "test", write: () => undefined });

  const tokenOf = (userId: string, role: Role) => issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role, name: string) {
    const [user] = await db
      .insert(users)
      .values({ loginId: `u-${randomUUID()}`, passwordHash: "argon2id$test", name, phoneEnc: "test-only", role, status: "ACTIVE", agencyId, termsVersion: "v1", termsAgreedAt: new Date() })
      .returning();
    return { id: user!.id, token: tokenOf(user!.id, role) };
  }

  /** 시험마다 새 대상자를 써서 날짜가 겹치지 않게 합니다. 생활지원사·사회복지사에게 배정합니다. */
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
    pool = new pg.Pool({ connectionString: url.toString(), max: 20 });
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
    social = await makeUser("SOCIAL_WORKER", "가상복지사");
    const result = await db.execute<{ today: string }>(sql`SELECT to_char((now() AT TIME ZONE 'Asia/Seoul')::date, 'YYYY-MM-DD') AS today`);
    today = result.rows[0]!.today;
    const outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger });
    const delivery = { resendMaxCount: config.report.resend_max_count, attachments: { get: async () => new TextEncoder().encode("%PDF-fake") } };
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      visitLogs: { db, logger, backdateDays: 7, jwtSecret: SECRET },
      reports: { db, outbox, jwtSecret: SECRET, logger, delivery },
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

  // ── 도우미 ─────────────────────────────────────────────────────────────

  async function call(method: "GET" | "POST" | "PATCH", url: string, token: string, payload?: unknown) {
    const response = await app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, ...(payload === undefined ? {} : { payload: payload as object }) });
    return { status: response.statusCode, body: response.json<Body>() };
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
    memo: "가상 메모",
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

  const save = (body: unknown) => call("POST", "/visit-logs", writer.token, body);
  const confirm = (id: string, body?: unknown) => call("POST", `/visit-logs/${id}/confirmation`, writer.token, body);
  const approve = (reportId: string) => call("POST", `/reports/${reportId}/approval`, social.token);
  const rowOf = async (id: string) => (await db.select().from(visitLogs).where(eq(visitLogs.id, id)))[0];
  const reportOf = async (id: string) => (await db.select().from(reports).where(eq(reports.id, id)))[0]!;
  const confirmedIds = async (recipientId: string) =>
    (await db.select({ id: visitLogs.id }).from(visitLogs).where(and(eq(visitLogs.recipientId, recipientId), eq(visitLogs.visitDate, today), eq(visitLogs.status, "CONFIRMED"))))
      .map((row) => row.id)
      .sort();

  async function dailyReport(recipientId: string, status: "PENDING_REVIEW" | "APPROVED") {
    const [row] = await db.insert(reports).values({ type: "DAILY", recipientId, reportDate: today, status, isTest: true }).returning();
    return row!.id;
  }

  async function draftOf(recipientId: string) {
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
      })
      .returning();
    return row!.id;
  }

  const expectApprovedConflict = (res: { status: number; body: Body }) => {
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: "REPORT_STATUS_CONFLICT", details: { reason: "REPORT_APPROVED" } });
  };

  /** 다른 연결에서 (대상자, 날짜) 잠금을 잡은 채 `work`를 합니다. 잠금 이름은 `lockRecipientDate`와 같습니다. */
  async function holdingDateLock<T>(recipientId: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`visit_logs:${recipientId}:${today}`]);
      return await work(client);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  }

  // ── 승인된 날짜의 모든 저장 경로 ─────────────────────────────────────────

  it("승인된 날짜에는 새 기록 저장이 409이고 기록이 생기지 않는다(같은 날짜 기록이 없어도)", async () => {
    const recipientId = await newRecipient();
    await dailyReport(recipientId, "APPROVED");
    expectApprovedConflict(await save(visitBody(recipientId)));
    expect(await confirmedIds(recipientId)).toEqual([]);
  });

  it("승인된 날짜에는 '새 기록으로 교체'·'둘 다 유지'가 409이고 기존 기록은 그대로다. '기존 기록 유지'는 아무것도 바꾸지 않아 200이다", async () => {
    const recipientId = await newRecipient();
    const existing = (await save(visitBody(recipientId))).body.data.visitLogId as string;
    await dailyReport(recipientId, "APPROVED");

    expectApprovedConflict(await save(visitBody(recipientId, { duplicateResolution: "REPLACE", memo: "바꿈" })));
    expectApprovedConflict(await save(visitBody(recipientId, { duplicateResolution: "KEEP_BOTH" })));
    const kept = await save(visitBody(recipientId, { duplicateResolution: "KEEP_EXISTING" }));
    expect(kept.status).toBe(200);
    expect(kept.body.data).toMatchObject({ visitLogId: existing, duplicateResolution: "KEEP_EXISTING" });

    expect(await confirmedIds(recipientId)).toEqual([existing]);
    expect(await rowOf(existing)).toMatchObject({ status: "CONFIRMED", memo: "가상 메모", supersededById: null });
  });

  it("승인된 날짜에는 수정·취소가 409이고 기록은 그대로다", async () => {
    const recipientId = await newRecipient();
    const id = (await save(visitBody(recipientId))).body.data.visitLogId as string;
    await dailyReport(recipientId, "APPROVED");
    expectApprovedConflict(await call("PATCH", `/visit-logs/${id}`, writer.token, { memo: "고침" }));
    expectApprovedConflict(await call("POST", `/visit-logs/${id}/cancellation`, writer.token));
    expect(await rowOf(id)).toMatchObject({ status: "CONFIRMED", memo: "가상 메모" });
  });

  it("승인된 날짜에는 PDF 확인 완료(중복 없음·교체·둘 다 유지)가 409이고 초안은 확인 전으로 남는다", async () => {
    const recipientId = await newRecipient();
    await dailyReport(recipientId, "APPROVED");
    const lone = await draftOf(recipientId);
    expectApprovedConflict(await confirm(lone));
    expect((await rowOf(lone))?.status).toBe("DRAFT");

    // 승인 전에 확정한 기록이 있는 날짜(승인 뒤 초안이 들어온 경우)
    const other = await newRecipient();
    const existing = (await save(visitBody(other))).body.data.visitLogId as string;
    await dailyReport(other, "APPROVED");
    const [draft] = await db.select().from(visitLogs).where(eq(visitLogs.id, await draftOf(other)));
    expectApprovedConflict(await confirm(draft!.id, { duplicateResolution: "REPLACE" }));
    expectApprovedConflict(await confirm(draft!.id, { duplicateResolution: "KEEP_BOTH" }));
    expect(await confirmedIds(other)).toEqual([existing]);
    expect((await rowOf(draft!.id))?.status).toBe("DRAFT");
  });

  // ── 승인과 기록 변경이 겹칠 때 ───────────────────────────────────────────

  it("승인이 진행 중(커밋 전)일 때 들어온 수정은 승인이 끝난 뒤 409가 된다", async () => {
    const recipientId = await newRecipient();
    const id = (await save(visitBody(recipientId))).body.data.visitLogId as string;
    const reportId = await dailyReport(recipientId, "PENDING_REVIEW");

    // 다른 연결이 승인과 같은 순서로 (대상자, 날짜) 잠금 → 승인 상태로 바꾸고 아직 커밋하지 않은 상태를 만듭니다.
    const patch = await holdingDateLock(recipientId, async (client) => {
      await client.query("UPDATE reports SET status = 'APPROVED' WHERE id = $1", [reportId]);
      const pending = call("PATCH", `/visit-logs/${id}`, writer.token, { memo: "승인 도중 고침" });
      await sleep(300);
      await client.query("COMMIT");
      return pending;
    });
    expectApprovedConflict(patch);
    expect(await rowOf(id)).toMatchObject({ status: "CONFIRMED", memo: "가상 메모" });
  });

  it("승인 API는 그 날짜의 기록 변경이 끝날 때까지 기다린다((대상자, 날짜) 잠금을 잡는다)", async () => {
    const recipientId = await newRecipient();
    await save(visitBody(recipientId));
    const reportId = await dailyReport(recipientId, "PENDING_REVIEW");

    // 응답을 객체에 담아 돌려줍니다. 약속(Promise)을 그대로 돌려주면 잠금을 풀기 전에 승인을 기다려 서로 멈춥니다.
    const { pending } = await holdingDateLock(recipientId, async () => {
      const started = approve(reportId);
      await sleep(300);
      // 잠금을 쥐고 있는 동안에는 승인되지 않습니다.
      expect((await reportOf(reportId)).status).toBe("PENDING_REVIEW");
      return { pending: started };
    });
    expect((await pending).status).toBe(200);
    expect((await reportOf(reportId)).status).toBe("APPROVED");
  });

  it("승인 전에 끝난 기록 변경은 같은 트랜잭션에서 '입력이 바뀜'을 켜고, 초안만 고치면 켜지 않는다", async () => {
    const recipientId = await newRecipient();
    const id = (await save(visitBody(recipientId))).body.data.visitLogId as string;
    const reportId = await dailyReport(recipientId, "PENDING_REVIEW");
    const draft = await draftOf(recipientId);
    expect((await call("PATCH", `/visit-logs/${draft}`, writer.token, { memo: "초안 고침" })).status).toBe(200);
    expect((await reportOf(reportId)).isInputChanged).toBe(false);

    expect((await call("PATCH", `/visit-logs/${id}`, writer.token, { memo: "고침" })).status).toBe(200);
    expect((await reportOf(reportId)).isInputChanged).toBe(true);
  });

  it("승인과 기록 변경(수정·교체·취소·새 저장)을 동시에 보내도, 바뀐 기록으로 승인되는 일이 없다", async () => {
    const kinds = ["PATCH", "REPLACE", "CANCEL", "KEEP_BOTH"] as const;
    for (let round = 0; round < 6; round += 1) {
      for (const kind of kinds) {
        const recipientId = await newRecipient();
        const id = (await save(visitBody(recipientId))).body.data.visitLogId as string;
        const reportId = await dailyReport(recipientId, "PENDING_REVIEW");
        const before = await confirmedIds(recipientId);

        const change = () => {
          if (kind === "PATCH") return call("PATCH", `/visit-logs/${id}`, writer.token, { memo: "동시 고침" });
          if (kind === "CANCEL") return call("POST", `/visit-logs/${id}/cancellation`, writer.token);
          return save(visitBody(recipientId, { duplicateResolution: kind }));
        };
        // 순서를 번갈아 보내 어느 쪽이 먼저 잠금을 잡든 확인합니다.
        const [approval, changed] = round % 2 === 0 ? await Promise.all([approve(reportId), change()]) : await Promise.all([change(), approve(reportId)]).then(([c, a]) => [a, c] as const);

        const report = await reportOf(reportId);
        if (approval.status === 200) {
          // 승인이 먼저: 기록은 그대로이고, 승인 뒤에는 더 바뀌지 않습니다.
          // (교체·취소된 기록은 상태 때문에, 그대로인 기록은 승인 때문에 409입니다.)
          expect(report.status).toBe("APPROVED");
          expectApprovedConflict(changed);
          expect(await confirmedIds(recipientId)).toEqual(before);
          expect(await rowOf(id)).toMatchObject({ memo: "가상 메모" });
          expect(report.isInputChanged).toBe(false);
          expect((await call("PATCH", `/visit-logs/${id}`, writer.token, { memo: "승인 뒤 고침" })).status).toBe(409);
          expect((await save(visitBody(recipientId, { duplicateResolution: "KEEP_BOTH" }))).status).toBe(409);
        } else {
          // 기록 변경이 먼저: "입력이 바뀜"이 켜져 승인이 409이고 보고서는 검토 대기로 남습니다(#972). 다시 생성해야 승인됩니다.
          expect(changed.status).toBeLessThan(300);
          expect(approval.status).toBe(409);
          expect(approval.body.error?.code).toBe("REPORT_INPUT_CHANGED");
          expect(report).toMatchObject({ status: "PENDING_REVIEW", isInputChanged: true });
        }
      }
    }
  });
});
