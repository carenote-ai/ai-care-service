import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { createLogger } from "../logger.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createRecipient, createUser } from "../queue/test-fixtures.js";
import { createEscalationPhaseRegistry, runEscalationPhase } from "./phase-registry.js";
import { notifyReassignedAssignees } from "./reassignment.js";
import { createStepTimeoutHandlers } from "./step-timeout.js";
import { readTimerDueAt, registerActionTimer, scheduleReadTimer } from "./timers.js";
import { requestLyingCheck } from "./lying-check.js";

// 누움 확인(`CONFIRM_ONLY`) 사건의 시간 흐름을 실제 PostgreSQL로 확인합니다 (명세 03 F-INC-08, 이슈 #176).
// 1차 무응답 → 2차(같은 누움 확인 요청), 2차 무응답 → 재확인 시작과 함께 낙상 체인(`CHAIN`)·보호자 알림. 그 전에는 보호자·본인에게 알림이 없습니다.

const { devices, guardians, incidentEvents, incidents, notifications, recipientAssignments, recipients } = schema;

describe.skipIf(!TEST_DB_URL)("누움 확인 사건의 단계 이동 (#176)", () => {
  let env: QueueTestEnv;
  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });

  const logger = createLogger({ service: "test", write: () => undefined });
  const registry = createEscalationPhaseRegistry(createStepTimeoutHandlers({ alert: config.alert, logger }));

  interface World {
    incidentId: string;
    recipientId: string;
    first: string;
    second: string;
    guardian: string;
    deviceId: string;
  }

  /** 누움 사건 하나: 1차 진행 중, `CONFIRM_ONLY`, 5분 전에 누움이 시작됐다고 감지 폰이 보낸 값. 확인 마감이 이미 지난 것으로 둡니다. */
  async function world(options: { guardianAlert?: boolean } = {}): Promise<World> {
    const { agency, user: first } = await createUser(env.db);
    const { user: second } = await createUser(env.db);
    const { user: guardian } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    await env.db.update(recipients).set({ isGuardianAlertEnabled: options.guardianAlert ?? true }).where(eq(recipients.id, recipient.id));
    await env.db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient.id, userId: second.id, alertPriority: 2 },
    ]);
    await env.db.insert(guardians).values({ recipientId: recipient.id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
    const [device] = await env.db
      .insert(devices)
      .values({ recipientId: recipient.id, location: "LIVING_ROOM", label: "거실", status: "ACTIVE", tokenId: randomUUID(), appVersion: "0.1.0" })
      .returning();
    const enteredAt = new Date(Date.now() - (config.alert.read_timeout_sec + 5) * 1000);
    const lyingSince = new Date(enteredAt.getTime() - 5 * 60_000);
    const traceId = `trace-${randomUUID()}`;
    const incidentId = await env.outbox.transaction(async (ctx) => {
      const [incident] = await ctx.tx
        .insert(incidents)
        .values({
          displayNo: `LYING-20261217-${randomUUID().slice(0, 8)}`,
          recipientId: recipient.id,
          type: "LYING_LONG",
          status: "NOTIFYING_1ST",
          escalationMode: "CONFIRM_ONLY",
          isTest: true,
          traceId,
          sourceDeviceId: device!.id,
          sourceEventId: randomUUID(),
          detectedAt: enteredAt,
          receivedAt: enteredAt,
          deviceSentAt: enteredAt,
          features: { lyingRule: "FLOOR", lyingSince: lyingSince.toISOString(), stillSec: 300 },
          currentStep: 1,
          stepEnteredAt: enteredAt,
          timerPhase: "READ",
          timerDueAt: readTimerDueAt(enteredAt, config.alert),
        })
        .returning();
      await scheduleReadTimer(ctx, config.alert, { incidentId: incident!.id, traceId, step: 1, enteredAt });
      await requestLyingCheck(ctx, { incident: incident!, userId: first.id, step: 1, now: enteredAt });
      return incident!.id;
    });
    return { incidentId, recipientId: recipient.id, first: first.id, second: second.id, guardian: guardian.id, deviceId: device!.id };
  }

  const incidentOf = async (id: string) => (await env.db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const notesOf = (id: string) => env.db.select().from(notifications).where(eq(notifications.incidentId, id));
  const run = (incidentId: string) => env.outbox.transaction((ctx) => runEscalationPhase(ctx, registry, { incidentId }));

  it("1차 확인 마감이 지나면 2차에게 같은 누움 확인 요청을 보내고, 보호자·본인에게는 보내지 않는다", async () => {
    const w = await world();
    const result = await run(w.incidentId);
    expect(result).toMatchObject({ kind: "ADVANCED" });

    const after = await incidentOf(w.incidentId);
    expect(after).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, escalationMode: "CONFIRM_ONLY", timerPhase: "READ" });
    const notes = await notesOf(w.incidentId);
    expect(notes.map((n) => [n.userId, n.type, n.step]).sort()).toEqual(
      [
        [w.first, "LYING_CHECK", 1],
        [w.second, "LYING_CHECK", 2],
      ].sort(),
    );
    const second = notes.find((n) => n.userId === w.second)!;
    // 감지 폰이 보낸 두 시각의 차 5분에, 사건이 생긴 뒤 흐른 시간(확인 마감 + 5초)을 더해 셉니다.
    const minutes = Math.round((5 * 60 + config.alert.read_timeout_sec + 5) / 60);
    expect(second.body).toContain(`거실에서 ${minutes}분째 누워 계십니다`);
    expect(notes.some((n) => n.userId === w.guardian)).toBe(false);
  });

  it("2차도 응답하지 않으면 재확인을 시작하면서 낙상 체인으로 바꾸고 그때 보호자에게 알린다", async () => {
    const w = await world();
    await run(w.incidentId);
    // 2차 확인 마감을 지난 것으로 만듭니다.
    await env.db.update(incidents).set({ timerDueAt: new Date(Date.now() - 1000) }).where(eq(incidents.id, w.incidentId));
    expect((await notesOf(w.incidentId)).some((n) => n.userId === w.guardian)).toBe(false);

    const result = await run(w.incidentId);
    expect(result).toMatchObject({ kind: "ADVANCED" });
    const after = await incidentOf(w.incidentId);
    expect(after).toMatchObject({ status: "NOTIFYING_2ND", escalationMode: "CHAIN", timerPhase: "RECHECK" });
    expect(after.recheckRequestId).not.toBeNull();
    const guardianNotes = (await notesOf(w.incidentId)).filter((n) => n.userId === w.guardian);
    expect(guardianNotes.map((n) => n.type)).toEqual(["INCIDENT_GUARDIAN"]);
    const events = await env.db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, w.incidentId));
    expect(events.some((e) => e.kind === "STEP_CHANGED" && (e.detail as { toMode?: string }).toMode === "CHAIN")).toBe(true);
  });

  it("보호자 알림이 꺼져 있으면 낙상 체인으로 바뀌어도 보호자에게 알리지 않는다", async () => {
    const w = await world({ guardianAlert: false });
    await run(w.incidentId);
    await env.db.update(incidents).set({ timerDueAt: new Date(Date.now() - 1000) }).where(eq(incidents.id, w.incidentId));
    await run(w.incidentId);
    expect((await incidentOf(w.incidentId)).escalationMode).toBe("CHAIN");
    expect((await notesOf(w.incidentId)).some((n) => n.userId === w.guardian)).toBe(false);
  });

  it("같은 마감 처리를 두 번 해도 2차 알림은 한 번이다", async () => {
    const w = await world();
    await run(w.incidentId);
    const second = await run(w.incidentId);
    expect(second.kind).toBe("DISCARDED");
    expect((await notesOf(w.incidentId)).filter((n) => n.userId === w.second)).toHaveLength(1);
  });

  it("누움 확인 요청을 연 담당자의 열람으로 조치 타이머(60초)가 시작된다", async () => {
    const w = await world();
    const [note] = await env.db.select().from(notifications).where(and(eq(notifications.incidentId, w.incidentId), eq(notifications.userId, w.first)));
    await env.db.update(incidents).set({ timerDueAt: new Date(Date.now() + 30_000) }).where(eq(incidents.id, w.incidentId));
    const result = await env.outbox.transaction((ctx) => registerActionTimer(ctx, config.alert, { notificationId: note!.id }));
    expect(result).toMatchObject({ kind: "REGISTERED", step: 1 });
    const after = await incidentOf(w.incidentId);
    expect(after).toMatchObject({ timerPhase: "ACTION", escalationMode: "CONFIRM_ONLY" });
    const dueIn = after.timerDueAt!.getTime() - Date.now();
    expect(dueIn).toBeGreaterThan((config.alert.action_timeout_sec - 5) * 1000);
    expect(dueIn).toBeLessThanOrEqual(config.alert.action_timeout_sec * 1000);
  });

  it("배정이 바뀌면 새 담당자에게 단계 알림이 아니라 누움 확인 요청이 간다", async () => {
    const w = await world();
    const { user: newSecond } = await createUser(env.db);
    await run(w.incidentId);
    await env.outbox.transaction((ctx) => notifyReassignedAssignees(ctx, { recipientId: w.recipientId, change: { newAssignees: { 2: newSecond.id } } }));
    const mine = (await notesOf(w.incidentId)).filter((n) => n.userId === newSecond.id);
    expect(mine.map((n) => [n.type, n.step])).toEqual([["LYING_CHECK", 2]]);
  });
});
