import { randomUUID } from "node:crypto";
import type { QueueMessage } from "@ai-care/contracts";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { createLogger } from "../logger.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createRecipient, createUser } from "../queue/test-fixtures.js";
import { requestFirstStep } from "./first-step.js";
import { createEscalationPhaseRegistry, runEscalationPhase } from "./phase-registry.js";
import { createStepTimeoutHandlers } from "./step-timeout.js";
import { readTimerDueAt } from "./timers.js";

// 담당자 부재(명세 02 F-RCP-06, 부록 B 101·179번, 이슈 #194 완료 조건 1~3)를 실제 PostgreSQL로 확인합니다.
// 사건은 #100과 같이 `NOTIFYING_1ST`·1단계로 넣고, 1단계 시작 공통 함수(`requestFirstStep`)를 같은 트랜잭션에서 부릅니다.

const { incidentEvents, incidents, notifications, outboxMessages, recipientAssignments, userAbsences } = schema;
const HOUR = 60 * 60 * 1000;

describe.skipIf(!TEST_DB_URL)("담당자 부재와 1단계 시작 (#194)", () => {
  let env: QueueTestEnv;
  const lines: string[] = [];
  const logger = createLogger({ service: "test", write: (line) => lines.push(line) });

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });

  const dbNow = async () => new Date((await env.tmp.pool.query<{ now: Date }>("SELECT now() AS now")).rows[0]!.now);

  /** 1·2차 배정이 있는 대상자. `absent`에 적은 쪽은 지금 부재 중(또는 `period`의 기간)으로 둡니다. */
  async function world(options: { absent?: ("first" | "second")[]; period?: { startsAgoMs: number; endsInMs: number }; withSecond?: boolean } = {}) {
    const { agency, user: first } = await createUser(env.db);
    const { user: second } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    const withSecond = options.withSecond ?? true;
    await env.db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
      ...(withSecond ? [{ recipientId: recipient.id, userId: second.id, alertPriority: 2 }] : []),
    ]);
    const now = await dbNow();
    const period = options.period ?? { startsAgoMs: HOUR, endsInMs: HOUR };
    for (const who of options.absent ?? []) {
      const userId = who === "first" ? first.id : second.id;
      await env.db.insert(userAbsences).values({ userId, startsAt: new Date(now.getTime() - period.startsAgoMs), endsAt: new Date(now.getTime() + period.endsInMs) });
    }
    return { recipientId: recipient.id, first: first.id, second: second.id };
  }

  /** #100과 같은 1단계 시작: 사건 행(`NOTIFYING_1ST`, 1단계, `READ`)과 `requestFirstStep`을 한 트랜잭션에 넣습니다. */
  async function startIncident(w: { recipientId: string }) {
    const traceId = `trace-${randomUUID()}`;
    return env.outbox.transaction(async (ctx) => {
      const at = new Date((await ctx.tx.execute<{ now: Date }>(sql`SELECT now() AS now`)).rows[0]!.now);
      const [incident] = await ctx.tx
        .insert(incidents)
        .values({
          displayNo: `FALL-20261218-${randomUUID().slice(0, 8)}`,
          recipientId: w.recipientId,
          type: "FALL",
          status: "NOTIFYING_1ST",
          escalationMode: "CHAIN",
          isTest: true,
          traceId,
          sourceEventId: randomUUID(),
          detectedAt: at,
          receivedAt: at,
          currentStep: 1,
          stepEnteredAt: at,
          timerPhase: "READ",
          timerDueAt: readTimerDueAt(at, config.alert),
        })
        .returning();
      const outcome = await requestFirstStep(ctx, { alert: config.alert, logger }, {
        incidentId: incident!.id,
        traceId,
        recipientId: w.recipientId,
        recipientName: "테스트 대상자",
        isGuardianAlertEnabled: false,
        cameraLabel: "안방",
        at,
      });
      return { incidentId: incident!.id, at, outcome };
    });
  }

  const incidentOf = async (id: string) => (await env.db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const stepNotes = (incidentId: string) =>
    env.db.select().from(notifications).where(eq(notifications.incidentId, incidentId)).orderBy(asc(notifications.createdAt));
  const readTimers = async (incidentId: string) =>
    (await env.db.select().from(outboxMessages).orderBy(asc(outboxMessages.createdAt)))
      .map((row) => row.envelope as QueueMessage)
      .filter((m) => m.incidentId === incidentId && m.type === "ESCALATION_TIMER" && m.payload.phase === "READ");

  it("1차가 부재이면 1차와 2차에게 같은 시점에 알리고, 2차 단계로 시작해 2차 확인 타이머가 바로 시작된다", async () => {
    const w = await world({ absent: ["first"] });
    const { incidentId, at, outcome } = await startIncident(w);
    expect(outcome).toEqual({ step: 2, isAllAbsent: false });

    const incident = await incidentOf(incidentId);
    expect(incident.status).toBe("NOTIFYING_2ND");
    expect(incident.currentStep).toBe(2);
    expect(incident.stepEnteredAt?.getTime()).toBe(at.getTime());
    expect(incident.timerDueAt?.getTime()).toBe(readTimerDueAt(at, config.alert).getTime());

    const notes = await stepNotes(incidentId);
    expect(notes.map((n) => [n.userId, n.step, n.type])).toEqual([
      [w.first, 1, "INCIDENT_STEP"],
      [w.second, 2, "INCIDENT_STEP"],
    ]);
    // 두 알림 모두 같은 트랜잭션(같은 DB 시각)에서 만들어집니다.
    expect(new Set(notes.map((n) => n.createdAt.getTime())).size).toBe(1);

    const timers = await readTimers(incidentId);
    expect(timers.map((m) => m.type === "ESCALATION_TIMER" && m.payload.step)).toEqual([1, 2]);

    const [event] = await env.db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, incidentId));
    expect(event?.kind).toBe("STEP_CHANGED");
    expect(event?.detail).toMatchObject({ reason: "ABSENCE", fromStep: 1, toStep: 2 });
  });

  it("먼저 넣어 둔 1단계 확인 타이머가 만료돼도 2차 단계를 바꾸지 않는다", async () => {
    const w = await world({ absent: ["first"] });
    const { incidentId } = await startIncident(w);
    const registry = createEscalationPhaseRegistry(createStepTimeoutHandlers({ alert: config.alert, logger }));
    const [firstTimer] = await readTimers(incidentId);
    if (firstTimer?.type !== "ESCALATION_TIMER") throw new Error("1단계 확인 타이머가 없음");
    const { step, phase, dueAt } = firstTimer.payload;
    const result = await env.outbox.transaction((ctx) => runEscalationPhase(ctx, registry, { incidentId, timer: { step, phase, dueAt: new Date(dueAt) } }));
    expect(result).toEqual({ kind: "DISCARDED", reason: "STALE" });
    const incident = await incidentOf(incidentId);
    expect([incident.status, incident.currentStep, incident.timerPhase]).toEqual(["NOTIFYING_2ND", 2, "READ"]);
  });

  it("1·2차가 모두 부재이면 부재를 적용하지 않고 정상 체인으로 가며 운영 알림 대상이다", async () => {
    const w = await world({ absent: ["first", "second"] });
    const { incidentId, outcome } = await startIncident(w);
    expect(outcome).toEqual({ step: 1, isAllAbsent: true });
    const incident = await incidentOf(incidentId);
    expect([incident.status, incident.currentStep]).toEqual(["NOTIFYING_1ST", 1]);
    expect((await stepNotes(incidentId)).map((n) => n.userId)).toEqual([w.first]);
  });

  it("2차만 부재이면 정상 체인이다(부록 B 179번)", async () => {
    const w = await world({ absent: ["second"] });
    const { incidentId, outcome } = await startIncident(w);
    expect(outcome).toEqual({ step: 1, isAllAbsent: false });
    expect((await incidentOf(incidentId)).status).toBe("NOTIFYING_1ST");
  });

  it("1차가 부재여도 2차 배정이 없으면 부재를 적용하지 않는다(사람 단계 없이 재확인으로 가지 않게)", async () => {
    const w = await world({ absent: ["first"], withSecond: false });
    const { incidentId, outcome } = await startIncident(w);
    expect(outcome).toEqual({ step: 1, isAllAbsent: false });
    expect((await incidentOf(incidentId)).status).toBe("NOTIFYING_1ST");
  });

  it("부재 기간이 끝났거나 아직 시작 전이면 정상 체인이다(자동 해제)", async () => {
    const ended = await world({ absent: ["first"], period: { startsAgoMs: 2 * HOUR, endsInMs: -1000 } });
    expect((await startIncident(ended)).outcome).toEqual({ step: 1, isAllAbsent: false });
    const upcoming = await world({ absent: ["first"], period: { startsAgoMs: -HOUR, endsInMs: 2 * HOUR } });
    expect((await startIncident(upcoming)).outcome).toEqual({ step: 1, isAllAbsent: false });
  });
});

