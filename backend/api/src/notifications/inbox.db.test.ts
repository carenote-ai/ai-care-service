import { randomBytes, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateUp, schema } from "@ai-care/shared/db";
import { renderIncidentNotification, requestIncidentNotification } from "@ai-care/shared/incident";
import { createOutbox } from "@ai-care/shared/queue";
import { createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { buildApp } from "../app.js";
import { canAccessRecipient, recipientAccessSql } from "../auth/assignment.js";
import { getHomeSummary } from "../users/summary.service.js";
import { NotificationInboxItem } from "@ai-care/contracts";

// 내 알림함 (#180 완료 조건: 최신순, 긴급·일반 구분, 다른 사용자의 알림은 보이지 않는다).
// `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).

const TEST_DB_URL = process.env.TEST_DB_URL;
const { agencies, guardians, incidents, notifications, recipientAssignments, recipients, users } = schema;
const RECIPIENT_NAME = "가명대상자";

type Db = ReturnType<typeof drizzle<typeof schema>>;

describe.skipIf(!TEST_DB_URL)("내 알림함 GET /notifications (#180)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let outbox: ReturnType<typeof createOutbox>;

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
    outbox = createOutbox({
      db,
      sqs: { send: async () => undefined },
      config: loadConfig().outbox,
      logger: createLogger({ service: "test", write: () => undefined }),
    });
  });

  afterAll(async () => {
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  async function createUser(agencyId: string, role: "CARE_WORKER" | "GUARDIAN") {
    const [user] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: "가명사용자",
        phoneEnc: "test-only",
        role,
        status: "ACTIVE",
        agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    return user!;
  }

  /** 대상자 1명, 1차 담당자, 보호자 1명, 사건 1건, 그리고 두 사람에게 간 알림. */
  async function world() {
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    const first = await createUser(agency!.id, "CARE_WORKER");
    const other = await createUser(agency!.id, "CARE_WORKER");
    const guardian = await createUser(agency!.id, "GUARDIAN");
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: `R-${randomUUID()}`,
        name: RECIPIENT_NAME,
        birthDate: "1940-01-01",
        gender: "F",
        addressRegion: "테스트동",
        addressDetailEnc: "test-only",
        phoneEnc: "test-only",
        agencyId: agency!.id,
        careGroup: "GENERAL",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: "test-only",
        healthNotesEnc: "test-only",
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .returning();
    await db.insert(recipientAssignments).values({ recipientId: recipient!.id, userId: first.id, alertPriority: 1 });
    await db.insert(guardians).values({ recipientId: recipient!.id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
    const [incident] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261208-${randomUUID().slice(0, 8)}`,
        recipientId: recipient!.id,
        type: "FALL",
        status: "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        isTest: true,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: new Date(),
        receivedAt: new Date(),
        currentStep: 1,
      })
      .returning();
    const text = { recipientName: RECIPIENT_NAME, cameraLabel: "안방", at: new Date("2026-12-08T05:32:00.000Z") };
    const created = await outbox.transaction(async (ctx) => {
      const step = await requestIncidentNotification(ctx, {
        incidentId: incident!.id,
        userId: first.id,
        type: "INCIDENT_STEP",
        step: 1,
        target: "ASSIGNEE",
        ...renderIncidentNotification("STEP_FALL", text),
        traceId: incident!.traceId,
      });
      const guard = await requestIncidentNotification(ctx, {
        incidentId: incident!.id,
        userId: guardian.id,
        type: "INCIDENT_GUARDIAN",
        step: null,
        target: "GUARDIAN",
        ...renderIncidentNotification("GUARDIAN_FALL", text),
        traceId: incident!.traceId,
      });
      return { stepId: step.notificationId, guardianNotificationId: guard.notificationId };
    });
    return { first, other, guardian, recipient: recipient!, incident: incident!, ...created };
  }


  const SECRET = randomBytes(24).toString("hex");
  type Role = "CARE_WORKER" | "GUARDIAN" | "SOCIAL_WORKER" | "ADMIN" | "RECIPIENT";

  const asActor = (user: { id: string; role: Role }) => ({ userId: user.id, role: user.role });

  async function list(user: { id: string; role: Role } | null, query = "") {
    const config = loadConfig();
    const logger = createLogger({ service: "test", write: () => undefined });
    const app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      notifications: { db, outbox, config, jwtSecret: SECRET, ackTokenSecret: SECRET, logger },
    });
    const token = user ? issueAccessToken({ userId: user.id, role: user.role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token : null;
    const res = await app.inject({ method: "GET", url: `/api/v1/notifications${query}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
    await app.close();
    return { status: res.statusCode, cache: res.headers["cache-control"], body: JSON.parse(res.body) as { data?: Array<Record<string, unknown>>; meta?: { nextCursor?: string | null }; error?: { code: string } } };
  }

  const markSent = (id: string, status: "QUEUED" | "SENT" | "DELIVERED" | "READ" | "ACTED" | "FAILED", createdAt?: Date) =>
    db.update(notifications).set({ status, ...(createdAt ? { createdAt } : {}) }).where(eq(notifications.id, id));

  it("본인에게 보낸 알림만 최신순으로 주고, 읽음 여부와 긴급·일반을 계약 형식으로 낸다", async () => {
    const w = await world();
    const [general] = await db
      .insert(notifications)
      .values({ userId: w.first.id, type: "REPORT_PENDING", channel: "GENERAL", status: "SENT", title: "보고서 확인 대기", body: "오늘 보고서가 올라왔습니다.", recipientId: w.recipient.id })
      .returning();
    await markSent(w.stepId, "DELIVERED", new Date("2026-12-18T01:00:00Z"));
    await markSent(general!.id, "READ", new Date("2026-12-18T02:00:00Z"));
    const res = await list(w.first);
    expect(res.status).toBe(200);
    const items = res.body.data ?? [];
    expect(items.map((i) => i.id)).toEqual([general!.id, w.stepId]);
    for (const item of items) expect(NotificationInboxItem.safeParse(item).success).toBe(true);
    expect(items[0]).toMatchObject({ channel: "GENERAL", isRead: true, type: "REPORT_PENDING" });
    expect(items[1]).toMatchObject({ channel: "EMERGENCY", isRead: false, step: 1, incidentId: w.incident.id });
    expect(Object.keys(items[0]!).sort()).toEqual(
      ["body", "channel", "createdAt", "id", "incidentId", "isRead", "recipientId", "reportId", "step", "title", "type", "visitLogId"].sort(),
    );
  });

  it("다른 사용자의 알림은 보이지 않는다", async () => {
    const w = await world();
    await markSent(w.stepId, "SENT");
    await markSent(w.guardianNotificationId, "SENT");
    expect(((await list(w.other)).body.data ?? []).length).toBe(0);
    const guardianItems = (await list(w.guardian)).body.data ?? [];
    expect(guardianItems.map((i) => i.id)).toEqual([w.guardianNotificationId]);
    expect(((await list(w.first)).body.data ?? []).map((i) => i.id)).toEqual([w.stepId]);
  });

  it("실패(FAILED) 알림은 나오지 않고, 보내지 않은(QUEUED) 알림은 읽지 않은 알림으로 나온다(토큰 없는 사람, 이슈 1057)", async () => {
    const w = await world();
    const queued = (await list(w.first)).body.data ?? [];
    expect(queued.length).toBeGreaterThan(0);
    expect(queued.find((item) => item.id === w.stepId)).toMatchObject({ isRead: false });
    await markSent(w.stepId, "FAILED");
    expect(((await list(w.first)).body.data ?? []).some((item) => item.id === w.stepId)).toBe(false);
    expect(((await list(w.first)).body.data ?? []).length).toBe(0);
    await markSent(w.stepId, "ACTED");
    expect(((await list(w.first)).body.data ?? [])[0]).toMatchObject({ id: w.stepId, isRead: true });
  });

  it("channel로 긴급·일반을 거르고, 값이 틀리면 400이다", async () => {
    const w = await world();
    await db.insert(notifications).values({ userId: w.first.id, type: "REPORT_PENDING", channel: "GENERAL", status: "SENT", title: "일반", body: "본문" });
    await markSent(w.stepId, "SENT");
    expect(((await list(w.first, "?channel=EMERGENCY")).body.data ?? []).map((i) => i.channel)).toEqual(["EMERGENCY"]);
    expect(((await list(w.first, "?channel=GENERAL")).body.data ?? []).map((i) => i.channel)).toEqual(["GENERAL"]);
    expect((await list(w.first, "?channel=NOPE")).status).toBe(400);
  });

  it("커서로 이어 받으면 빠지거나 겹치는 알림이 없다", async () => {
    const w = await world();
    // 준비 단계의 단계 알림(`QUEUED`)도 이제 목록에 나오므로(이슈 1057), 이 시험이 넣는 5건만 남게 실패로 돌려 뺍니다.
    await markSent(w.stepId, "FAILED");
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const [row] = await db
        .insert(notifications)
        .values({ userId: w.first.id, type: "REPORT_PENDING", channel: "GENERAL", status: "SENT", title: `알림 ${i}`, body: "본문", createdAt: new Date(Date.UTC(2026, 11, 18, 3, i)) })
        .returning();
      ids.push(row!.id);
    }
    const seen: string[] = [];
    let cursor: string | null | undefined;
    for (let pages = 0; pages < 5; pages += 1) {
      const res = await list(w.first, `?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      expect(res.status).toBe(200);
      seen.push(...(res.body.data ?? []).map((i) => i.id as string));
      cursor = res.body.meta?.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual([...ids].reverse());
    expect((await list(w.first, "?cursor=broken")).status).toBe(400);
  });

  it("배정이 빠지거나 보호자 연결이 끊긴 뒤에는 이름이 든 옛 알림이 목록에서 빠진다", async () => {
    const w = await world();
    await markSent(w.stepId, "SENT");
    await markSent(w.guardianNotificationId, "SENT");
    await db.delete(recipientAssignments).where(eq(recipientAssignments.userId, w.first.id));
    const afterAssign = await list(w.first);
    expect(afterAssign.body.data ?? []).toEqual([]);
    expect(JSON.stringify(afterAssign.body)).not.toContain(RECIPIENT_NAME);
    await db.update(guardians).set({ unlinkedAt: new Date() }).where(eq(guardians.userId, w.guardian.id));
    expect((await list(w.guardian)).body.data ?? []).toEqual([]);
  });

  it("목록 응답은 중간에서 저장하지 않게 한다(대상자 성명이 든 문구)", async () => {
    const w = await world();
    await markSent(w.stepId, "SENT");
    expect((await list(w.first)).cache).toBe("no-store");
  });

  it("읽지 않은 수(홈 요약)는 목록과 같은 기준이라 접근이 끊긴 대상자의 알림을 세지 않는다", async () => {
    const w = await world();
    await markSent(w.stepId, "DELIVERED");
    await markSent(w.guardianNotificationId, "DELIVERED");
    expect((await getHomeSummary(db, asActor(w.first))).unreadNotifications).toBe(1);
    expect((await getHomeSummary(db, asActor(w.guardian))).unreadNotifications).toBe(1);
    await db.delete(recipientAssignments).where(eq(recipientAssignments.userId, w.first.id));
    await db.update(guardians).set({ unlinkedAt: new Date() }).where(eq(guardians.userId, w.guardian.id));
    expect((await getHomeSummary(db, asActor(w.first))).unreadNotifications).toBe(0);
    expect((await getHomeSummary(db, asActor(w.guardian))).unreadNotifications).toBe(0);
    // 목록과 건수가 같이 0이다
    expect((await list(w.first)).body.data ?? []).toEqual([]);
  });

  it("목록 쿼리의 접근 조건(recipientAccessSql)은 canAccessRecipient와 같은 결과를 낸다", async () => {
    const w = await world();
    const actors = [asActor(w.first), asActor(w.other), asActor(w.guardian), { userId: randomUUID(), role: "ADMIN" as const }, { userId: w.first.id, role: "RECIPIENT" as const }];
    const check = async () => {
      for (const actor of actors) {
        const [row] = await db.select({ ok: sql<boolean>`${recipientAccessSql(actor, sql`${w.recipient.id}::uuid`)}` }).from(users).limit(1);
        expect(row?.ok, `${actor.role}`).toBe(await canAccessRecipient(db, actor, w.recipient.id));
      }
    };
    await check();
    await db.delete(recipientAssignments).where(eq(recipientAssignments.userId, w.first.id));
    await db.update(guardians).set({ unlinkedAt: new Date() }).where(eq(guardians.userId, w.guardian.id));
    await check();
  });

  it("관리자는 status 없이 부르면 403, 토큰이 없으면 401이다", async () => {
    await world();
    const [agency] = await db.select({ id: schema.agencies.id }).from(schema.agencies).limit(1);
    const [admin] = await db
      .insert(users)
      .values({ loginId: `a-${randomUUID()}`, passwordHash: "argon2id$test", name: "가명관리자", phoneEnc: "test-only", role: "ADMIN", status: "ACTIVE", agencyId: agency!.id, termsVersion: "v1", termsAgreedAt: new Date() })
      .returning();
    const res = await list({ id: admin!.id, role: "ADMIN" });
    expect(res.status).toBe(403);
    expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
    expect((await list(null)).status).toBe(401);
  });

  it("알림 행은 지우지도 바꾸지도 않는다: 목록은 읽기만 한다", async () => {
    const w = await world();
    await markSent(w.stepId, "SENT");
    await list(w.first);
    const [row] = await db.select({ status: notifications.status }).from(notifications).where(eq(notifications.id, w.stepId));
    expect(row?.status).toBe("SENT");
  });
});
