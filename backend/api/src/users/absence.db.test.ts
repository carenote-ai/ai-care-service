import { randomBytes, randomUUID } from "node:crypto";
import { RecipientAssignment, UserAbsenceResponse } from "@ai-care/contracts";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig, type Logger } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";
import { kstIsoString } from "@ai-care/shared/reports";

// 담당자 부재 `GET`·`PUT`·`DELETE /users/me/absence`와 배정 탭의 부재 표시(명세 02 F-RCP-06, 06장 2-1, 부록 B 101·228번, #194)를
// 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다. 사람 이름은 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const HOUR = 60 * 60 * 1000;

const { agencies, auditLogs, recipientAssignments, recipients, userAbsences, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; details: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

describe.skipIf(!TEST_DB_URL)("담당자 부재 API (#194)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });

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
    const logger: Logger = createLogger({ service: "test", level: "debug", write: () => undefined });
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      auth: { db, config, jwtSecret: SECRET, webOrigins: [], secureCookie: true, logger },
      recipients: {
        db,
        config,
        jwtSecret: SECRET,
        cipher,
        outbox: createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger }),
      },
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

  const tokenOf = (userId: string, role: Role) => issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role) {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: `가상${role}${randomBytes(2).toString("hex")}`,
        phoneEnc: await cipher.encrypt("phone", "010-0000-0000"),
        role,
        status: "ACTIVE",
        agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    return { ...row!, token: tokenOf(row!.id, role) };
  }

  async function call(method: "GET" | "PUT" | "DELETE", url: string, token: string, payload?: unknown) {
    const res = await app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload: payload as object | undefined });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body };
  }

  const dbNow = async () => new Date((await pool.query<{ now: Date }>("SELECT now() AS now")).rows[0]!.now);
  const auditCount = async (action: "ABSENCE_SET" | "ABSENCE_CLEARED", userId: string) =>
    (await db.select().from(auditLogs).where(and(eq(auditLogs.action, action), eq(auditLogs.targetId, userId)))).length;

  it("부재를 설정·조회·해제하고, 설정·해제가 감사 로그에 남는다", async () => {
    const worker = await makeUser("CARE_WORKER");
    expect((await call("GET", "/users/me/absence", worker.token)).body.data).toBeNull();

    const now = await dbNow();
    const startsAt = kstIsoString(new Date(now.getTime() - HOUR));
    const endsAt = kstIsoString(new Date(now.getTime() + 2 * HOUR));
    const put = await call("PUT", "/users/me/absence", worker.token, { startsAt, endsAt });
    expect(put.status).toBe(200);
    expect(UserAbsenceResponse.parse(put.body.data)).toEqual({ startsAt, endsAt, isActive: true });
    expect((await call("GET", "/users/me/absence", worker.token)).body.data).toEqual({ startsAt, endsAt, isActive: true });
    expect(await auditCount("ABSENCE_SET", worker.id)).toBe(1);

    // 다시 설정하면 1건을 바꿉니다(사용자당 1건).
    const later = { startsAt: kstIsoString(new Date(now.getTime() + HOUR)), endsAt: kstIsoString(new Date(now.getTime() + 3 * HOUR)) };
    expect((await call("PUT", "/users/me/absence", worker.token, later)).body.data).toEqual({ ...later, isActive: false });
    expect(await db.select().from(userAbsences).where(eq(userAbsences.userId, worker.id))).toHaveLength(1);

    const del = await call("DELETE", "/users/me/absence", worker.token);
    expect([del.status, del.body.data]).toEqual([200, null]);
    expect((await call("GET", "/users/me/absence", worker.token)).body.data).toBeNull();
    expect(await auditCount("ABSENCE_CLEARED", worker.id)).toBe(1);

    // 없는 부재를 해제하면 아무것도 바꾸지 않고 감사 로그도 남기지 않습니다.
    expect((await call("DELETE", "/users/me/absence", worker.token)).status).toBe(200);
    expect(await auditCount("ABSENCE_CLEARED", worker.id)).toBe(1);
  });

  it("끝이 시작보다 앞서거나 지금보다 앞서면 400 `VALIDATION_FAILED`이고 저장하지 않는다", async () => {
    const worker = await makeUser("SOCIAL_WORKER");
    const now = await dbNow();
    const reversed = await call("PUT", "/users/me/absence", worker.token, {
      startsAt: kstIsoString(new Date(now.getTime() + 2 * HOUR)),
      endsAt: kstIsoString(new Date(now.getTime() + HOUR)),
    });
    expect([reversed.status, reversed.body.error?.code]).toEqual([400, "VALIDATION_FAILED"]);
    const past = await call("PUT", "/users/me/absence", worker.token, {
      startsAt: kstIsoString(new Date(now.getTime() - 3 * HOUR)),
      endsAt: kstIsoString(new Date(now.getTime() - HOUR)),
    });
    expect([past.status, past.body.error?.code]).toEqual([400, "VALIDATION_FAILED"]);
    expect(past.body.error?.details).toEqual({ fields: [{ field: "endsAt", reason: "past" }] });
    expect(await db.select().from(userAbsences).where(eq(userAbsences.userId, worker.id))).toHaveLength(0);
    expect(await auditCount("ABSENCE_SET", worker.id)).toBe(0);
  });

  it("기간이 끝난 부재는 조회에서 없는 것으로 본다(자동 해제)", async () => {
    const worker = await makeUser("CARE_WORKER");
    const now = await dbNow();
    await db.insert(userAbsences).values({ userId: worker.id, startsAt: new Date(now.getTime() - 3 * HOUR), endsAt: new Date(now.getTime() - HOUR) });
    expect((await call("GET", "/users/me/absence", worker.token)).body.data).toBeNull();
  });

  it("관리자·보호자는 부르지 못한다(403)", async () => {
    for (const role of ["ADMIN", "GUARDIAN"] as const) {
      const user = await makeUser(role);
      expect((await call("GET", "/users/me/absence", user.token)).status).toBe(403);
    }
  });

  it("배정 조회에 담당자의 진행 중이거나 예정인 부재가 실리고, 없는 담당자는 `null`이다(AD-042)", async () => {
    const admin = await makeUser("ADMIN");
    const first = await makeUser("CARE_WORKER");
    const second = await makeUser("SOCIAL_WORKER");
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-A${randomBytes(3).toString("hex")}`,
        name: "가상대상자",
        birthDate: "1945-03-02",
        gender: "여",
        addressRegion: "가상시 가상구 가상동",
        addressDetailEnc: await cipher.encrypt("address", "가상 주소"),
        phoneEnc: await cipher.encrypt("phone", "010-0000-0000"),
        agencyId,
        careGroup: "INTENSIVE",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: await cipher.encrypt("contact", "[]"),
        healthNotesEnc: await cipher.encrypt("health", ""),
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: false,
        status: "ACTIVE",
      })
      .returning();
    await db.insert(recipientAssignments).values([
      { recipientId: recipient!.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient!.id, userId: second.id, alertPriority: 2 },
    ]);
    const now = await dbNow();
    const startsAt = kstIsoString(new Date(now.getTime() - HOUR));
    const endsAt = kstIsoString(new Date(now.getTime() + HOUR));
    expect((await call("PUT", "/users/me/absence", first.token, { startsAt, endsAt })).status).toBe(200);

    const res = await call("GET", `/recipients/${recipient!.id}/assignments`, admin.token);
    expect(res.status).toBe(200);
    const items = (res.body.data as unknown[]).map((item) => RecipientAssignment.parse(item));
    expect(items.find((i) => i.userId === first.id)?.absence).toEqual({ startsAt, endsAt, isActive: true });
    expect(items.find((i) => i.userId === second.id)?.absence).toBeNull();
  });
});
