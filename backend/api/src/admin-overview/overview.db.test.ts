import { randomBytes, randomUUID } from "node:crypto";
import { AdminOverviewResponse } from "@ai-care/contracts";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { buildApp } from "../app.js";

// 이슈 #191 관리자 개요 `GET /admin/overview`(F-ADM-01)를 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다.
// 사람·주소·전화번호는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");

const { agencies, devices, incidentEvents, incidents, notifications, pushTokens, recipientAssignments, recipients, refreshTokens, reports, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];

describe.skipIf(!TEST_DB_URL)("관리자 개요 (#191)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  let otherAgencyId: string;
  let backlog: () => Promise<number | null> = async () => 7;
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
    const made = await db
      .insert(agencies)
      .values([
        { sido: "서울특별시", sigungu: "종로구", name: "테스트 기관 가", reportEmail: "a@example.test", phone: "02-000-0000" },
        { sido: "서울특별시", sigungu: "중구", name: "테스트 기관 나", reportEmail: "b@example.test", phone: "02-000-0001" },
      ])
      .returning();
    agencyId = made[0]!.id;
    otherAgencyId = made[1]!.id;
    app = await buildApp({
      logger: createLogger({ service: "test", level: "debug", write: () => undefined }),
      checkDatabase: async () => undefined,
      adminOverview: { db, jwtSecret: SECRET, config, readQueueBacklog: () => backlog() },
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

  const ago = (min: number) => sql`now() - (${min} * interval '1 minute')` as unknown as Date;
  const agoDays = (days: number) => sql`now() - (${days} * interval '1 day')` as unknown as Date;

  async function makeUser(role: Role, opts: { agency?: string | null; status?: "ACTIVE" | "PENDING"; lastSeenAt?: Date | null } = {}) {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: `가상${role}${randomBytes(2).toString("hex")}`,
        phoneEnc: await cipher.encrypt("phone", "010-0000-0000"),
        role,
        status: opts.status ?? "ACTIVE",
        agencyId: opts.agency === undefined ? agencyId : opts.agency,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
        lastSeenAt: opts.lastSeenAt === undefined ? new Date() : opts.lastSeenAt,
      })
      .returning();
    return row!;
  }
  type User = Awaited<ReturnType<typeof makeUser>>;
  const tokenOf = (user: User) => issueAccessToken({ userId: user.id, role: user.role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function get(user: User | null, query = "") {
    const res = await app.inject({ method: "GET", url: `/api/v1/admin/overview${query}`, headers: user ? { authorization: `Bearer ${tokenOf(user)}` } : {} });
    return { status: res.statusCode, body: JSON.parse(res.body || "{}") as { data?: AdminOverviewResponse; error?: { code: string } }, raw: res.body };
  }

  async function makeRecipient(agency: string, createdAt: Date | null = agoDays(3)) {
    const [row] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-${randomBytes(3).toString("hex").toUpperCase()}`,
        name: "가상대상자홍길동",
        birthDate: "1945-03-02",
        gender: "여",
        addressRegion: "가상시 가상구 가상동",
        addressDetailEnc: await cipher.encrypt("address", "가상아파트 999호"),
        phoneEnc: await cipher.encrypt("phone", "010-9999-8888"),
        agencyId: agency,
        careGroup: "INTENSIVE",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: await cipher.encrypt("contact", "[]"),
        livingNotes: "가상 메모",
        healthNotesEnc: await cipher.encrypt("health", "가상"),
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
        ...(createdAt ? { createdAt } : {}),
      })
      .returning();
    return row!;
  }

  async function makeIncident(recipientId: string, overrides: Partial<typeof incidents.$inferInsert> = {}) {
    const [row] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261215-${randomBytes(4).toString("hex")}`,
        recipientId,
        type: "FALL",
        status: "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        isTest: false,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: sql`now()` as unknown as Date,
        receivedAt: new Date(),
        currentStep: 1,
        stepEnteredAt: ago(1),
        timerPhase: "READ",
        timerDueAt: sql`now() + interval '1 minute'` as unknown as Date,
        score: 82,
        verification: "OK",
        features: {},
        ...overrides,
      })
      .returning();
    return row!;
  }

  it("로그인하지 않으면 401, 관리자가 아니면 403", async () => {
    expect((await get(null)).status).toBe(401);
    for (const role of ["SOCIAL_WORKER", "CARE_WORKER", "GUARDIAN"] as const) {
      const res = await get(await makeUser(role));
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
    }
  });

  it("각 수치가 DB 집계와 같고 다른 기관의 값은 세지 않는다", async () => {
    const mine = await makeRecipient(agencyId);
    const mine2 = await makeRecipient(agencyId);
    const theirs = await makeRecipient(otherAgencyId);
    const worker1 = await makeUser("CARE_WORKER", { lastSeenAt: new Date() });
    const worker2 = await makeUser("CARE_WORKER", { lastSeenAt: agoDays(config.auth.inactive_warn_day + 2) });
    const worker3 = await makeUser("CARE_WORKER", { lastSeenAt: null });
    const outsider = await makeUser("CARE_WORKER", { agency: otherAgencyId, lastSeenAt: agoDays(30) });
    await db.insert(recipientAssignments).values([
      { recipientId: mine.id, userId: worker1.id, alertPriority: 1 },
      { recipientId: mine.id, userId: worker2.id, alertPriority: 2 },
      { recipientId: mine.id, userId: worker3.id, alertPriority: null }, // 순서 없음은 세지 않음
      { recipientId: theirs.id, userId: outsider.id, alertPriority: 1 },
    ]);
    // worker1만 수신 가능(살아 있는 로그인 + 알림 켜짐)
    await db.insert(refreshTokens).values({ userId: worker1.id, tokenHash: randomUUID(), expiresAt: sql`now() + interval '1 day'` as unknown as Date });
    await db.insert(pushTokens).values({ userId: worker1.id, fcmToken: randomUUID(), platform: "android", isNotificationEnabled: true, isEmergencyChannelEnabled: true });

    // 오늘의 사건: 진행 1차, 119, 종료 + 테스트 1건 + 다른 기관 1건. 어제 진행 중 1건(마감 지남), 어제 종료 1건, 어제 119 전환 2건
    const first = await makeIncident(mine.id);
    await makeIncident(mine.id, { status: "ESCALATED_119", timerPhase: null, timerDueAt: null });
    await makeIncident(mine.id, { status: "RESOLVED", timerPhase: null, timerDueAt: null });
    await makeIncident(mine2.id, { isTest: true, status: "NOTIFYING_2ND" }); // 대상자마다 진행 중인 체인은 하나뿐입니다
    await makeIncident(theirs.id);
    await makeIncident(mine.id, { status: "RECOVERY_PENDING", detectedAt: agoDays(1), timerDueAt: ago(5) });
    await makeIncident(mine.id, { status: "RESOLVED", detectedAt: agoDays(1), timerPhase: null, timerDueAt: null });
    // 어제 감지해 아직 끝내지 않은 119 전환 2건(#1129). 접수 재시도 마감이 지난 사건도 "마감이 지난"에는 세지 않습니다.
    await makeIncident(mine.id, { status: "ESCALATED_119", detectedAt: agoDays(1), timerPhase: null, timerDueAt: null });
    await makeIncident(mine2.id, { status: "ESCALATED_119", detectedAt: agoDays(1), timerPhase: "CALL_RETRY", timerDueAt: ago(5) });
    await db.insert(incidentEvents).values({ incidentId: first.id, kind: "RESUMED", occurredAt: new Date() } as typeof incidentEvents.$inferInsert);
    await db.insert(notifications).values([
      { userId: worker1.id, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId: first.id, step: 1, status: "FAILED", title: "t", body: "b" },
      { userId: worker1.id, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId: first.id, step: 1, status: "READ", title: "t", body: "b" },
    ]);

    await db.insert(devices).values([
      { recipientId: mine.id, location: "LIVING_ROOM", label: "거실", status: "ACTIVE", tokenId: randomUUID(), appVersion: "1.0.0", lastHeartbeatAt: new Date() },
      { recipientId: mine.id, location: "BEDROOM", label: "안방", status: "ACTIVE", tokenId: randomUUID(), appVersion: "1.0.0" }, // heartbeat를 한 번도 보내지 않은 기기도 끊김(#1054)
      { recipientId: mine.id, location: "BEDROOM", label: "폐기", status: "REVOKED", tokenId: randomUUID(), appVersion: "1.0.0", offlineSince: ago(10) },
      { recipientId: theirs.id, location: "LIVING_ROOM", label: "남의 기기", status: "ACTIVE", tokenId: randomUUID(), appVersion: "1.0.0", offlineSince: ago(10) },
    ]);
    await makeUser("CARE_WORKER", { status: "PENDING" });
    await makeUser("CARE_WORKER", { status: "PENDING", agency: otherAgencyId });
    await db.insert(reports).values({ type: "DAILY", recipientId: mine.id, reportDate: sql`(now() AT TIME ZONE 'Asia/Seoul')::date - 1` as unknown as string, status: "PENDING_REVIEW", isTest: false });

    const admin = await makeUser("ADMIN");
    const res = await get(admin);
    expect(res.status).toBe(200);
    const data = AdminOverviewResponse.parse(res.body.data);
    expect(data.includeTest).toBe(false);
    expect(Date.parse(data.today.to) - Date.parse(data.today.from)).toBe(86400_000);
    expect(data.incidents).toMatchObject({ total: 3, inProgress: 5, resumedCount: 1, overdueCount: 1 });
    expect(data.incidents.byStatus).toMatchObject({ NOTIFYING_1ST: 1, NOTIFYING_2ND: 0, RECOVERY_PENDING: 0, ESCALATED_119: 1, RESOLVED: 1, DISMISSED: 0 });
    expect(data.devices).toEqual({ online: 1, offline: 1 });
    expect(data.pendingSignupCount).toBe(1);
    expect(data.failedPushCount).toBe(1);
    expect(data.queueBacklogCount).toBe(7);
    expect(data.assignees).toEqual({ unreachableCount: 1, inactiveCount: 1 });
    expect(data.dailyReportBatch).toMatchObject({ total: 2, created: 1, ratio: 0.5 });
    expect(data.lastRestartResult).toBeNull();

    // 대상자·담당자 이름과 ID가 응답에 없다.
    expect(res.raw).not.toContain("가상대상자홍길동");
    expect(res.raw).not.toContain(mine.id);
    expect(res.raw).not.toContain(worker1.id);
    expect(res.raw).not.toContain(first.id);
  });

  it("includeTest=true면 테스트 사건을 더하고 기기·가입 수치는 그대로다", async () => {
    const admin = await makeUser("ADMIN");
    const excluded = (await get(admin)).body.data!;
    const included = await get(admin, "?includeTest=true");
    expect(included.status).toBe(200);
    expect(included.body.data!.includeTest).toBe(true);
    expect(included.body.data!.incidents.total).toBe(excluded.incidents.total + 1);
    expect(included.body.data!.incidents.byStatus.NOTIFYING_2ND).toBe(excluded.incidents.byStatus.NOTIFYING_2ND + 1);
    expect(included.body.data!.devices).toEqual(excluded.devices);
    expect(included.body.data!.pendingSignupCount).toBe(excluded.pendingSignupCount);
    expect((await get(admin, "?includeTest=maybe")).status).toBe(400);
  });

  it("기관이 없는 관리자는 모든 기관을 센다", async () => {
    const all = await makeUser("ADMIN", { agency: null });
    const data = (await get(all)).body.data!;
    expect(data.devices).toEqual({ online: 1, offline: 2 });
    expect(data.pendingSignupCount).toBe(2);
  });

  it("큐 속성을 읽지 못하면 queueBacklogCount는 null이고 나머지는 그대로다", async () => {
    const admin = await makeUser("ADMIN");
    backlog = async () => {
      throw new Error("AccessDenied");
    };
    try {
      const res = await get(admin);
      expect(res.status).toBe(200);
      expect(res.body.data!.queueBacklogCount).toBeNull();
      expect(res.body.data!.devices).toEqual({ online: 1, offline: 1 });
    } finally {
      backlog = async () => 7;
    }
  });
});
