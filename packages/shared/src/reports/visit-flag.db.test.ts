import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/load.js";
import { migrateUp } from "../db/migrate.js";
import { notifications, outboxMessages, pushTokens, recipientAssignments, users, visitLogs } from "../db/schema/index.js";
import { createTempDatabase, TEST_DB_URL, type TempDatabase } from "../db/test-db.js";
import { createLogger } from "../logger.js";
import { createOutbox } from "../queue/outbox.js";
import { createRecipient, createUser, testDb, type TestDb } from "../queue/test-fixtures.js";
import { createVisitFlagHook, VISIT_FLAG_TEXT } from "./visit-flag.js";
import type { VisitLogChangeKind } from "./visit-log-changed.js";

// 이슈 #187 입력 기반 규칙 알림 자리를 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다.
// API를 거친 저장·수정은 backend/api `visit-flag.db.test.ts`가 봅니다. 여기서는 확인 완료(PDF)·취소·대체와 같은 기록의 중복을 봅니다.

const DATE = "2026-12-09";
const logger = createLogger({ service: "test", write: () => undefined });

describe.skipIf(!TEST_DB_URL)("VISIT_FLAG 입력 기반 규칙 알림 (#187)", () => {
  let tmp: TempDatabase;
  let db: TestDb;
  let careWorkerId: string;
  let agencyId: string;

  beforeAll(async () => {
    tmp = await createTempDatabase(TEST_DB_URL as string);
    await migrateUp(tmp.pool);
    db = testDb(tmp.pool);
    const { agency, user } = await createUser(db);
    careWorkerId = user.id;
    agencyId = agency.id;
  });
  afterAll(async () => {
    await tmp?.drop();
  });

  const hook = () => createVisitFlagHook({ db, outbox: createOutbox({ db, sqs: { send: async () => undefined }, config: loadConfig().outbox, logger }) });

  /** 생활지원사와 사회복지사를 배정한 새 대상자. */
  async function setup() {
    const recipient = await createRecipient(db, agencyId);
    const { user } = await createUser(db);
    await db.update(users).set({ role: "SOCIAL_WORKER", status: "ACTIVE" }).where(eq(users.id, user.id));
    await db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: careWorkerId },
      { recipientId: recipient.id, userId: user.id },
    ]);
    return { recipientId: recipient.id, socialWorkerId: user.id };
  }

  async function addLog(recipientId: string, fields: Partial<typeof visitLogs.$inferInsert> = {}) {
    const [row] = await db
      .insert(visitLogs)
      .values({
        recipientId,
        careWorkerId,
        schemaVersion: "0.2-draft",
        status: "CONFIRMED",
        source: "PDF",
        visitDate: DATE,
        startTime: "10:00",
        endTime: "10:30",
        serviceType: "VISIT",
        health: "GOOD",
        mealStatus: "CONFIRMED",
        mealCount: 2,
        medication: "TAKEN",
        emotion: "STABLE",
        specialNote: "NONE",
        confirmedAt: new Date(),
        ...fields,
      })
      .returning();
    return row!;
  }

  const change = (recipientId: string, visitLogId: string, kind: VisitLogChangeKind) => ({ kind, visitLogId, recipientId, visitDate: DATE, actorUserId: careWorkerId, traceId: "trace-flag" });
  const flagsOf = async (userId: string) => (await db.select().from(notifications).where(eq(notifications.userId, userId))).filter((row) => row.type === "VISIT_FLAG");

  it("PDF 확인 완료(CONFIRMED)한 위기 언급 기록이면 배정 사회복지사에게만 일반 채널 VISIT_FLAG가 간다", async () => {
    const { recipientId, socialWorkerId } = await setup();
    const log = await addLog(recipientId, { emotion: "CRISIS_MENTION" });
    await hook()(change(recipientId, log.id, "CONFIRMED"));
    expect(await flagsOf(socialWorkerId)).toMatchObject([{ channel: "GENERAL", visitLogId: log.id, body: VISIT_FLAG_TEXT.CRISIS_MENTION }]);
    expect(await flagsOf(careWorkerId)).toEqual([]);
  });

  it("같은 기록으로 여러 번 와도(수정, 동시 도착) 사회복지사마다 한 번만 만든다", async () => {
    const { recipientId, socialWorkerId } = await setup();
    const log = await addLog(recipientId, { emotion: "CRISIS_MENTION" });
    const run = hook();
    await Promise.all([run(change(recipientId, log.id, "CREATED")), run(change(recipientId, log.id, "UPDATED"))]);
    await run(change(recipientId, log.id, "UPDATED"));
    expect(await flagsOf(socialWorkerId)).toHaveLength(1);
  });

  it("취소·대체 알림과, 확정이 아닌 기록(확인 전 초안·취소된 기록)에는 보내지 않는다", async () => {
    const { recipientId, socialWorkerId } = await setup();
    const confirmed = await addLog(recipientId, { emotion: "CRISIS_MENTION" });
    const draft = await addLog(recipientId, { emotion: "CRISIS_MENTION", status: "DRAFT", confirmedAt: null });
    const cancelled = await addLog(recipientId, { emotion: "CRISIS_MENTION", status: "CANCELLED" });
    const run = hook();
    await run(change(recipientId, confirmed.id, "CANCELLED"));
    await run(change(recipientId, confirmed.id, "SUPERSEDED"));
    await run(change(recipientId, draft.id, "UPDATED"));
    await run(change(recipientId, cancelled.id, "UPDATED"));
    expect(await flagsOf(socialWorkerId)).toEqual([]);
  });

  it("규칙에 맞지 않는 기록(우울·고독, 미수신 1회, 음성 이상 없음)에는 보내지 않는다", async () => {
    const { recipientId, socialWorkerId } = await setup();
    const calm = await addLog(recipientId, { emotion: "DEPRESSED_LONELY" });
    const once = await addLog(recipientId, { serviceType: "PHONE", callResult: "MISSED", missedCallCount: 1, emotion: null, health: null, mealStatus: null, mealCount: null, medication: null });
    const voice = await addLog(recipientId, { serviceType: "PHONE", callResult: "ANSWERED", voiceAbnormality: "NONE" });
    const run = hook();
    for (const log of [calm, once, voice]) await run(change(recipientId, log.id, "CREATED"));
    expect(await flagsOf(socialWorkerId)).toEqual([]);
  });

  it("받는 사람에게 푸시 토큰이 있으면 visitLogId를 가리키는 PUSH_SEND(일반)를 아웃박스에 넣는다", async () => {
    const { recipientId, socialWorkerId } = await setup();
    await db.insert(pushTokens).values({ userId: socialWorkerId, fcmToken: `token-${socialWorkerId}`, platform: "android", isNotificationEnabled: true, isEmergencyChannelEnabled: true });
    const log = await addLog(recipientId, { serviceType: "PHONE", callResult: "ANSWERED", voiceAbnormality: "DELAYED" });
    await hook()(change(recipientId, log.id, "CREATED"));
    const [flag] = await flagsOf(socialWorkerId);
    expect(flag).toMatchObject({ visitLogId: log.id, body: VISIT_FLAG_TEXT.VOICE_ABNORMAL });
    const sent = (await db.select().from(outboxMessages)).filter((row) => (row.envelope as { payload: { notificationId?: string } }).payload.notificationId === flag!.id);
    expect(sent).toMatchObject([{ messageType: "PUSH_SEND", envelope: { payload: { target: "GENERAL" } } }]);
  });
});
