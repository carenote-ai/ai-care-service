import { randomBytes, randomUUID } from "node:crypto";
import { GuardianRecipientListItem } from "@ai-care/contracts";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig, type Logger } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox } from "@ai-care/shared/queue";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";

// 이슈 #146 중간발표 범위: 보호자 홈(`GD-010`)이 읽는 보호자 범위 `GET /recipients`를 실제 PostgreSQL로 확인합니다.
// `TEST_DB_URL`이 있을 때만 돕니다(테스트마다 임시 DB). 사람·주소·전화번호는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const ADDRESS_PLAIN = "가상아파트 비밀동 999호";
const PHONE_PLAIN = "010-9999-8888";
const WORKER_PHONE_PLAIN = "010-5555-4444";
const HEALTH_PLAIN = "가상 기저질환 메모";
const CONTACT_PLAIN = "가상비상연락인";
const ALLOWED_KEYS = ["activeIncident", "agency", "condition", "id", "lastReportDeliveredAt", "name", "phone"];

const { agencies, guardians, incidents, recipientAssignments, recipients, reportDeliveries, reports, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string };
  meta?: { nextCursor?: string | null };
}

describe.skipIf(!TEST_DB_URL)("보호자 범위 GET /recipients (#146)", () => {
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
    // 정리 때 `DROP DATABASE … WITH (FORCE)`가 닫히는 중인 연결을 끊어도 시험이 실패하지 않게 합니다(#812).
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

  // ── 도우미 ─────────────────────────────────────────────────────────────
  const tokenOf = (userId: string, role: Role) => issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role, overrides: Partial<typeof users.$inferInsert> = {}) {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: `가상${role}${randomBytes(2).toString("hex")}`,
        phoneEnc: await cipher.encrypt("phone", role === "GUARDIAN" ? "010-0000-0000" : WORKER_PHONE_PLAIN),
        role,
        status: "ACTIVE",
        agencyId: role === "GUARDIAN" ? null : agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
        ...overrides,
      })
      .returning();
    return row!;
  }

  async function get(url: string, token: string | null) {
    const res = await app.inject({ method: "GET", url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body, raw: res.body };
  }

  let seq = 0;
  async function makeRecipient(overrides: Partial<typeof recipients.$inferInsert> = {}) {
    seq += 1;
    const [row] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-G${String(seq).padStart(5, "0")}`,
        name: `가상대상자${seq}`,
        birthDate: "1945-03-02",
        gender: "여",
        addressRegion: "가상시 가상구 가상동",
        addressDetailEnc: await cipher.encrypt("address", ADDRESS_PLAIN),
        phoneEnc: await cipher.encrypt("phone", PHONE_PLAIN),
        agencyId,
        careGroup: "INTENSIVE",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: await cipher.encrypt("contact", JSON.stringify([{ name: CONTACT_PLAIN, relationship: "자녀", phone: "010-7777-6666" }])),
        healthNotesEnc: await cipher.encrypt("health", HEALTH_PLAIN),
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
        ...overrides,
      })
      .returning();
    return row!;
  }

  const link = (recipientId: string, userId: string, overrides: Partial<typeof guardians.$inferInsert> = {}) =>
    db.insert(guardians).values({ recipientId, userId, relationship: "자녀", linkedAt: new Date(), ...overrides });

  const addIncident = (recipientId: string, overrides: Partial<typeof incidents.$inferInsert> = {}) =>
    db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261209-${randomBytes(4).toString("hex")}`,
        recipientId,
        type: "FALL",
        status: "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        isTest: true,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: sql`now() - interval '1 minute'` as unknown as Date,
        receivedAt: new Date(),
        currentStep: 1,
        timerPhase: "READ",
        ...overrides,
      })
      .returning()
      .then(([row]) => row!);

  let reportSeq = 0;
  async function deliverReport(recipientId: string, guardianUserId: string, overrides: Partial<typeof reportDeliveries.$inferInsert> = {}, deliveredAt?: Date) {
    const [report] = await db
      .insert(reports)
      .values({ type: "DAILY", recipientId, reportDate: `2026-11-${String(1 + (reportSeq++ % 28)).padStart(2, "0")}`, status: "APPROVED", isTest: true } as typeof reports.$inferInsert)
      .returning();
    await db.insert(reportDeliveries).values({
      reportId: report!.id,
      audience: "GUARDIAN",
      channel: "APP_PUSH",
      guardianUserId,
      status: "DELIVERED",
      deliveredAt: deliveredAt ?? new Date(),
      ...overrides,
    } as typeof reportDeliveries.$inferInsert);
  }

  async function guardianWith(...recipientsOf: Array<Partial<typeof recipients.$inferInsert>>) {
    const guardian = await makeUser("GUARDIAN");
    const made = [];
    for (const overrides of recipientsOf) {
      const recipient = await makeRecipient(overrides);
      await link(recipient.id, guardian.id);
      made.push(recipient);
    }
    return { guardian, recipients: made, token: tokenOf(guardian.id, "GUARDIAN") };
  }

  // ── 시험 ───────────────────────────────────────────────────────────────
  it("연결된 운영 중 대상자만 오고, 끊긴·연결되지 않은·운영 중이 아닌·지워진 대상자는 오지 않는다", async () => {
    const { guardian, recipients: mine, token } = await guardianWith({}, {});
    const unlinked = await makeRecipient();
    await link(unlinked.id, guardian.id, { unlinkedAt: new Date() });
    const stranger = await makeRecipient();
    const other = await makeUser("GUARDIAN");
    await link(stranger.id, other.id);
    const preparing = await makeRecipient({ status: "PREPARING" });
    await link(preparing.id, guardian.id);
    const deleted = await makeRecipient({ deletedAt: new Date() });
    await link(deleted.id, guardian.id);
    await makeRecipient(); // 아무도 연결되지 않음

    const res = await get("/recipients", token);
    expect(res.status).toBe(200);
    expect((res.body.data as Array<{ id: string }>).map((item) => item.id)).toEqual(mine.map((row) => row.id));
  });

  it("항목의 키가 허용 목록과 정확히 같고 계약을 통과하며, 금지 값이 응답 어디에도 없다", async () => {
    const { guardian, recipients: [recipient], token } = await guardianWith({});
    const worker = await makeUser("CARE_WORKER");
    await db.insert(recipientAssignments).values({ recipientId: recipient!.id, userId: worker.id, alertPriority: 1 });
    await addIncident(recipient!.id);
    await deliverReport(recipient!.id, guardian.id);

    const res = await get("/recipients", token);
    expect(res.status).toBe(200);
    for (const item of res.body.data as Array<Record<string, unknown>>) {
      expect(Object.keys(item).sort()).toEqual(ALLOWED_KEYS);
      expect(GuardianRecipientListItem.safeParse(item).success).toBe(true);
      expect(Object.keys(item.activeIncident as object).sort()).toEqual(["detectedAt", "id", "type"]);
      expect(Object.keys(item.agency as object).sort()).toEqual(["name", "phone"]);
    }
    for (const secret of [ADDRESS_PLAIN, HEALTH_PLAIN, CONTACT_PLAIN, "1945-03-02", WORKER_PHONE_PLAIN, "RC-G"]) {
      expect(res.raw).not.toContain(secret);
    }
    const [item] = res.body.data as Array<{ phone: string; agency: { name: string; phone: string } }>;
    expect(item!.phone).toBe(PHONE_PLAIN);
    expect(item!.agency).toEqual({ name: "테스트 기관", phone: "02-000-0000" });
  });

  it("전화번호가 없으면 phone이 null이다", async () => {
    const { token } = await guardianWith({ phoneEnc: null });
    const res = await get("/recipients", token);
    expect(res.body.data[0].phone).toBeNull();
  });

  it("진행 중 사건이 없으면 NORMAL·null, 있으면 CHECK_NEEDED이고 activeIncident가 채워진다", async () => {
    const { recipients: [calm, hurt], token } = await guardianWith({}, {});
    const incident = await addIncident(hurt!.id);
    const res = await get("/recipients", token);
    const byId = new Map((res.body.data as Array<{ id: string; condition: string; activeIncident: { id: string; type: string; detectedAt: string } | null }>).map((item) => [item.id, item]));
    expect(byId.get(calm!.id)).toMatchObject({ condition: "NORMAL", activeIncident: null });
    const active = byId.get(hurt!.id)!;
    expect(active.condition).toBe("CHECK_NEEDED");
    expect(active.activeIncident?.id).toBe(incident.id);
    expect(active.activeIncident?.type).toBe("FALL");
    expect(active.activeIncident?.detectedAt).toMatch(/Z$|[+-]\d\d:\d\d$/);
  });

  it("끝난 사건(RESOLVED·DISMISSED)은 진행 중으로 보지 않는다", async () => {
    const { recipients: [recipient], token } = await guardianWith({});
    await addIncident(recipient!.id, { status: "RESOLVED" });
    await addIncident(recipient!.id, { status: "DISMISSED" });
    const res = await get("/recipients", token);
    expect(res.body.data[0]).toMatchObject({ condition: "NORMAL", activeIncident: null });
  });

  it("공유 알림이 꺼진 대상자는 같은 사건이 있어도 NORMAL·null이다", async () => {
    const { recipients: [off, on], token } = await guardianWith({ isGuardianAlertEnabled: false }, { isGuardianAlertEnabled: true });
    await addIncident(off!.id);
    await addIncident(on!.id);
    const res = await get("/recipients", token);
    const byId = new Map((res.body.data as Array<{ id: string; condition: string; activeIncident: unknown }>).map((item) => [item.id, item]));
    expect(byId.get(off!.id)).toMatchObject({ condition: "NORMAL", activeIncident: null });
    expect(byId.get(on!.id)?.condition).toBe("CHECK_NEEDED");
  });

  it("lastReportDeliveredAt은 이 보호자에게 DELIVERED된 보호자용 보고서의 가장 최근 전달 시각이다", async () => {
    const { guardian, recipients: [recipient, none], token } = await guardianWith({}, {});
    const other = await makeUser("GUARDIAN");
    await link(recipient!.id, other.id);
    const older = new Date("2026-12-01T01:00:00Z");
    const newest = new Date("2026-12-05T01:00:00Z");
    await deliverReport(recipient!.id, guardian.id, {}, older);
    await deliverReport(recipient!.id, guardian.id, {}, newest);
    await deliverReport(recipient!.id, guardian.id, { status: "PENDING", deliveredAt: null }); // 아직 전달 전
    await deliverReport(recipient!.id, guardian.id, { audience: "AGENCY", guardianUserId: null, agencyId, channel: "EMAIL" }, new Date("2026-12-07T01:00:00Z"));
    await deliverReport(recipient!.id, other.id, {}, new Date("2026-12-08T01:00:00Z")); // 다른 보호자

    const res = await get("/recipients", token);
    const byId = new Map((res.body.data as Array<{ id: string; lastReportDeliveredAt: string | null }>).map((item) => [item.id, item]));
    expect(new Date(byId.get(recipient!.id)!.lastReportDeliveredAt!).toISOString()).toBe(newest.toISOString());
    expect(byId.get(none!.id)!.lastReportDeliveredAt).toBeNull();
  });

  it("커서로 이어 받는다", async () => {
    const { token } = await guardianWith({}, {}, {});
    const first = await get("/recipients?limit=2", token);
    expect(first.body.data).toHaveLength(2);
    expect(first.body.meta?.nextCursor).toBeTruthy();
    const second = await get(`/recipients?limit=2&cursor=${encodeURIComponent(first.body.meta!.nextCursor!)}`, token);
    expect(second.body.data).toHaveLength(1);
    expect(second.body.meta?.nextCursor ?? null).toBeNull();
  });

  it("연결된 어르신이 없으면 빈 목록이다", async () => {
    const guardian = await makeUser("GUARDIAN");
    const res = await get("/recipients", tokenOf(guardian.id, "GUARDIAN"));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });

  it("보호자의 view=dashboard는 403이고, 상세는 목록 항목과 같은 허용 목록이다(#120)", async () => {
    const { recipients: [recipient], token } = await guardianWith({});
    const dashboard = await get("/recipients?view=dashboard", token);
    expect(dashboard.status).toBe(403);
    expect(dashboard.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
    const detail = await get(`/recipients/${recipient!.id}`, token);
    expect(detail.status).toBe(200);
    expect(detail.body.data).toEqual(((await get("/recipients", token)).body.data as unknown[])[0]);
    expect((await get("/recipients", null)).status).toBe(401);
  });
});
