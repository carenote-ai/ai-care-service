import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateUp, schema } from "@ai-care/shared/db";
import { renderIncidentNotification, requestIncidentNotification } from "@ai-care/shared/incident";
import { createOutbox } from "@ai-care/shared/queue";
import { createLogger, issueAccessToken, loadConfig, AppError } from "@ai-care/shared";
import { NotificationContentResponse } from "@ai-care/contracts";
import { buildApp } from "../app.js";
import { getNotificationContent } from "./notifications.service.js";

// 알림 1건의 문구 조회 서비스 (#102 완료 조건 4번: 푸시에는 이름이 없고, 다른 사람의 알림 ID로 문구를 조회하면 거부된다).
// `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).

const TEST_DB_URL = process.env.TEST_DB_URL;
const { agencies, guardians, incidents, notifications, recipientAssignments, recipients, users } = schema;
const RECIPIENT_NAME = "가명대상자";

type Db = ReturnType<typeof drizzle<typeof schema>>;

describe.skipIf(!TEST_DB_URL)("알림 문구 조회 (#102)", () => {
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

  const asReader = (user: { id: string; role: "CARE_WORKER" | "GUARDIAN" | "SOCIAL_WORKER" | "ADMIN" | "RECIPIENT" }) => ({ userId: user.id, role: user.role });

  async function rejection(promise: Promise<unknown>): Promise<AppError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      return error as AppError;
    }
    throw new Error("거부되어야 합니다");
  }

  const SECRET = randomBytes(24).toString("hex");

  async function get(notificationId: string, user: { id: string; role: "CARE_WORKER" | "GUARDIAN" | "SOCIAL_WORKER" | "ADMIN" | "RECIPIENT" } | null) {
    const config = loadConfig();
    const logger = createLogger({ service: "test", write: () => undefined });
    const app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      notifications: { db, outbox, config, jwtSecret: SECRET, ackTokenSecret: SECRET, logger },
    });
    const token = user ? issueAccessToken({ userId: user.id, role: user.role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token : null;
    const res = await app.inject({ method: "GET", url: `/api/v1/notifications/${notificationId}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
    await app.close();
    return { status: res.statusCode, body: JSON.parse(res.body), cache: res.headers["cache-control"] };
  }

  it("GET /notifications/{notificationId}는 본인 알림의 문구를 계약 형식으로 주고 저장하지 않게 한다", async () => {
    const w = await world();
    const res = await get(w.guardianNotificationId, w.guardian);
    expect(res.status).toBe(200);
    expect(res.cache).toBe("no-store");
    expect(NotificationContentResponse.safeParse(res.body.data).success).toBe(true);
    expect(Object.keys(res.body.data).sort()).toEqual(
      ["body", "channel", "createdAt", "incidentId", "notificationId", "recipientId", "reportId", "step", "title", "type", "visitLogId"].sort(),
    );
  });

  it("GET /notifications/{notificationId}는 다른 사람의 알림이면 404, 토큰이 없으면 401이다", async () => {
    const w = await world();
    const other = await get(w.stepId, w.guardian);
    expect(other.status).toBe(404);
    expect(JSON.stringify(other.body)).not.toContain(RECIPIENT_NAME);
    expect((await get(w.stepId, null)).status).toBe(401);
  });

  it("받는 사람 본인에게는 템플릿 문구와 대상을 내준다", async () => {
    const w = await world();
    const mine = await getNotificationContent(db, asReader(w.first), w.stepId);
    expect(mine).toMatchObject({
      notificationId: w.stepId,
      type: "INCIDENT_STEP",
      channel: "EMERGENCY",
      status: "QUEUED",
      step: 1,
      incidentId: w.incident.id,
      title: `[낙상 의심] ${RECIPIENT_NAME} 님`,
      body: "안방 · 14:32 감지. 지금 확인해 주세요.",
    });
    const theirs = await getNotificationContent(db, asReader(w.guardian), w.guardianNotificationId);
    expect(theirs).toMatchObject({ type: "INCIDENT_GUARDIAN", step: null, title: `[확인 필요] ${RECIPIENT_NAME} 님` });
  });

  it("다른 사람의 알림 ID로 조회하면 거부되고, 없는 알림과 같은 응답이라 있는지도 알 수 없다", async () => {
    const w = await world();
    const stranger = await rejection(getNotificationContent(db, asReader(w.other), w.stepId));
    expect(stranger.code).toBe("RESOURCE_NOT_FOUND");
    expect(stranger.httpStatus).toBe(404);
    // 같은 대상자의 보호자라도 담당자에게 간 알림은 못 본다
    expect((await rejection(getNotificationContent(db, asReader(w.guardian), w.stepId))).code).toBe("RESOURCE_NOT_FOUND");
    expect((await rejection(getNotificationContent(db, asReader(w.first), randomUUID()))).code).toBe("RESOURCE_NOT_FOUND");
    expect((await rejection(getNotificationContent(db, asReader(w.first), "not-a-uuid"))).code).toBe("RESOURCE_NOT_FOUND");
    // 응답 오류에 문구·이름이 없다
    expect(JSON.stringify(stranger)).not.toContain(RECIPIENT_NAME);
  });

  it("배정이 빠지거나 보호자 연결이 끊긴 뒤에는 예전 알림이어도 이름이 든 문구를 내주지 않는다(403 RECIPIENT_NOT_ASSIGNED)", async () => {
    const w = await world();
    await db.delete(recipientAssignments).where(eq(recipientAssignments.userId, w.first.id));
    expect((await rejection(getNotificationContent(db, asReader(w.first), w.stepId))).code).toBe("RECIPIENT_NOT_ASSIGNED");
    await db.update(guardians).set({ unlinkedAt: new Date() }).where(eq(guardians.userId, w.guardian.id));
    expect((await rejection(getNotificationContent(db, asReader(w.guardian), w.guardianNotificationId))).code).toBe("RECIPIENT_NOT_ASSIGNED");
  });

  it("알림 행은 지우지 않는다: 조회는 읽기만 한다", async () => {
    const w = await world();
    await getNotificationContent(db, asReader(w.first), w.stepId);
    const rows = await db.select({ id: notifications.id }).from(notifications);
    expect(rows.some((r) => r.id === w.stepId)).toBe(true);
  });
});
