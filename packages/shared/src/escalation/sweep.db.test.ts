import { randomUUID } from "node:crypto";
import type { EscalationPhase, IncidentStatus } from "@ai-care/contracts";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { renderIncidentNotification } from "../incident/notification-templates.js";
import { createLogger } from "../logger.js";
import { createPgDedupe } from "../ops-alert/dedupe.js";
import { createOpsAlerter } from "../ops-alert/send.js";
import { FakeOpsAlertTransport } from "../ops-alert/transport.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createRecipient, createUser } from "../queue/test-fixtures.js";
import { createCallRetryHandlers } from "./call-retry.js";
import { createEscalationPhaseRegistry, type EscalationPhaseRegistry } from "./phase-registry.js";
import { withResumeRules } from "./resume-rules.js";
import { createStepTimeoutHandlers } from "./step-timeout.js";
import { findDueIncidents, startEscalationSweep, sweepDueIncidents, type EscalationSweepDeps } from "./sweep.js";
import { readTimerDueAt } from "./timers.js";

// 이슈 #107 완료 조건 가운데 긴급 워커 쪽 주기 점검과 늦어진 사건 이어 가기를 실제 PostgreSQL로 확인합니다.
// 시간을 기다리지 않고 사건의 마감 시각(`timer_due_at`)과 감지 시각을 과거로 넣어 늦음을 만듭니다. 타이머 메시지는 큐에 넣지 않습니다(사라진 것과 같음).
// DLQ 처리기에서 도는 점검(할 일 5·6)은 `dlq-sweep.db.test.ts`에서 확인합니다.

const { incidentEvents, incidents, notifications, outboxMessages, recipientAssignments } = schema;
const READ_SEC = config.alert.read_timeout_sec;
const STALE_MIN = config.alert.stale_message_min;
const MIN = 60 * 1000;

describe.skipIf(!TEST_DB_URL)("주기 점검과 늦어진 사건 이어 가기 (#107)", () => {
  let env: QueueTestEnv;
  let transport: FakeOpsAlertTransport;
  const logger = createLogger({ service: "test", write: () => undefined });

  beforeAll(async () => {
    env = await setupQueueTestEnv();
    transport = new FakeOpsAlertTransport(logger);
  });
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    transport.sent.length = 0;
    // 다른 시험의 사건이 점검 대상에 섞이지 않게 남은 다음 동작을 비웁니다.
    await env.tmp.pool.query("UPDATE incidents SET timer_phase = NULL, timer_due_at = NULL");
  });

  const sendOpsAlert = () =>
    createOpsAlerter({ transport, dedupe: createPgDedupe(env.tmp.pool), logger, policy: { attempts: 1, delaysSec: [], timeoutSec: 1 } });
  const registryOf = (retried: string[] = []): EscalationPhaseRegistry =>
    withResumeRules(
      createEscalationPhaseRegistry(
        createStepTimeoutHandlers({ alert: config.alert, logger }),
        createCallRetryHandlers({ alert: config.alert, retryAcceptance: async (id) => void retried.push(id) }),
      ),
      { alert: config.alert, logger, sendOpsAlert: sendOpsAlert() },
    );
  const sweep = (overrides: Partial<EscalationSweepDeps> = {}) =>
    sweepDueIncidents({ db: env.db, alert: config.alert, outbox: env.outbox, registry: registryOf(), sendOpsAlert: sendOpsAlert(), logger, ...overrides });

  const dbNowMs = async () => new Date((await env.tmp.pool.query<{ now: Date }>("SELECT now() AS now")).rows[0]!.now).getTime();

  interface World {
    incidentId: string;
    first: string;
    second: string;
  }

  /**
   * 사건 하나: `step` 단계 진행 중, 그 단계 담당자에게 단계 알림(`QUEUED`), 다음 동작 `phase`, 마감은 지금보다 `lateMs` 전.
   * 감지 시각은 `ageMs` 전(기본: 마감 1분 전). 타이머 메시지는 넣지 않습니다.
   */
  async function world(options: { step?: 1 | 2; phase?: EscalationPhase; lateMs: number; ageMs?: number; status?: IncidentStatus }): Promise<World> {
    const step = options.step ?? 1;
    const { agency, user: first } = await createUser(env.db);
    const { user: second } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    await env.db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient.id, userId: second.id, alertPriority: 2 },
    ]);
    const now = await dbNowMs();
    const dueAt = new Date(now - options.lateMs);
    const detectedAt = new Date(now - (options.ageMs ?? options.lateMs + MIN));
    const traceId = `trace-${randomUUID()}`;
    const incidentId = await env.outbox.transaction(async (ctx) => {
      const [incident] = await ctx.tx
        .insert(incidents)
        .values({
          displayNo: `FALL-20261210-${randomUUID().slice(0, 8)}`,
          recipientId: recipient.id,
          type: "FALL",
          status: options.status ?? (step === 1 ? "NOTIFYING_1ST" : "NOTIFYING_2ND"),
          escalationMode: "CHAIN",
          isTest: true,
          traceId,
          sourceEventId: randomUUID(),
          detectedAt,
          receivedAt: detectedAt,
          currentStep: step,
          stepEnteredAt: new Date(dueAt.getTime() - READ_SEC * 1000),
          timerPhase: options.phase ?? "READ",
          timerDueAt: dueAt,
        })
        .returning();
      await requestIncidentNotification(ctx, {
        incidentId: incident!.id,
        userId: step === 1 ? first.id : second.id,
        type: "INCIDENT_STEP",
        step,
        target: "ASSIGNEE",
        ...renderIncidentNotification("STEP_FALL", { recipientName: "테스트 대상자", cameraLabel: "안방", at: detectedAt }),
        traceId,
      });
      return incident!.id;
    });
    return { incidentId, first: first.id, second: second.id };
  }

  const incidentOf = async (id: string) => (await env.db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const stepNotes = (incidentId: string, step: 1 | 2) =>
    env.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.incidentId, incidentId), eq(notifications.type, "INCIDENT_STEP"), eq(notifications.step, step)))
      .orderBy(asc(notifications.createdAt));
  const eventsOf = (incidentId: string, kind: string) =>
    env.db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, kind as never)));
  const pushSendsFor = async (notificationId: string) =>
    (await env.db.select().from(outboxMessages)).filter((row) => (row.envelope as { payload: { notificationId?: string } }).payload.notificationId === notificationId);

  describe("마감 시각 기준 점검 (할 일 1·2·4)", () => {
    it("타이머 메시지 없이도 마감이 지난 1차 사건을 2차로 넘기고 2차 담당자에게 알린다", async () => {
      const w = await world({ lateMs: 5 * 1000 });

      const result = await sweep();

      expect(result).toMatchObject({ due: 1, advanced: 1, unhandled: 0, failed: 0 });
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "READ" });
      const seconds = await stepNotes(w.incidentId, 2);
      expect(seconds.map((n) => n.userId)).toEqual([w.second]);
    });

    it("1차 알림이 아직 QUEUED여도 다시 발행하지 않고 2차로 넘긴다", async () => {
      const w = await world({ lateMs: 5 * 1000 });
      const [first] = await stepNotes(w.incidentId, 1);
      expect(first!.status).toBe("QUEUED");

      await sweep();

      expect(await stepNotes(w.incidentId, 1)).toHaveLength(1);
      expect(await pushSendsFor(first!.id)).toHaveLength(1);
      expect((await incidentOf(w.incidentId)).status).toBe("NOTIFYING_2ND");
    });

    it("마감 전 사건, 이미 다음 단계로 넘어간 사건, 끝난 사건은 건드리지 않는다", async () => {
      const notDue = await world({ lateMs: -30 * 1000 });
      const closed = await world({ lateMs: 5 * 1000, status: "RESOLVED" });
      const before = [await incidentOf(notDue.incidentId), await incidentOf(closed.incidentId)];

      const due = await findDueIncidents(env.db, { limit: config.alert.sweep_batch_size });
      await sweep();

      expect(due).not.toContain(notDue.incidentId);
      expect(due).not.toContain(closed.incidentId);
      expect([await incidentOf(notDue.incidentId), await incidentOf(closed.incidentId)]).toEqual(before);
    });

    it("점검 4곳이 동시에 돌아도 2차 알림은 한 번이다", async () => {
      const w = await world({ lateMs: 5 * 1000 });
      const others = [env.another(), env.another(), env.another()];

      const results = await Promise.all([sweep(), ...others.map((o) => sweep({ outbox: o.outbox }))]);
      await Promise.all(others.map((o) => o.close()));

      expect(results.reduce((sum, r) => sum + r.advanced, 0)).toBe(1);
      expect(await stepNotes(w.incidentId, 2)).toHaveLength(1);
    });
  });

  describe("바꾸지 못한 사건이 쌓여도 (리뷰 반영)", () => {
    it("처리기가 없거나 바꾸지 못한 사건이 묶음보다 많아도 뒤의 사건을 이어 간다", async () => {
      // 마감이 더 이른 막힌 사건들: 처리기 없음(UNOBSERVED) 2건, 처리기가 바꾸지 못함(CALL_RETRY인데 119 전) 2건
      const stuck = [
        await world({ lateMs: 60 * 1000, step: 2, phase: "UNOBSERVED" }),
        await world({ lateMs: 59 * 1000, step: 2, phase: "UNOBSERVED" }),
        await world({ lateMs: 58 * 1000, step: 2, phase: "CALL_RETRY" }),
        await world({ lateMs: 57 * 1000, step: 2, phase: "CALL_RETRY" }),
      ];
      const target = await world({ lateMs: 5 * 1000 });

      const result = await sweep({ alert: { ...config.alert, sweep_batch_size: 1 } });

      expect((await incidentOf(target.incidentId)).status).toBe("NOTIFYING_2ND");
      expect(result.advanced).toBe(1);
      for (const w of stuck) {
        expect((await incidentOf(w.incidentId)).status).toBe("NOTIFYING_2ND");
      }
    });
  });

  describe("처리기가 없는 다음 동작 (할 일 3)", () => {
    it("사건을 바꾸지 않고 운영에 한 번만 알린다", async () => {
      const w = await world({ lateMs: 5 * 1000, step: 2, phase: "UNOBSERVED" });
      const before = await incidentOf(w.incidentId);

      const first = await sweep();
      await sweep();

      expect(first.unhandled).toBe(1);
      expect(await incidentOf(w.incidentId)).toEqual(before);
      expect(transport.sent).toHaveLength(1);
      expect(transport.sent[0]).toContain("NO_HANDLER_UNOBSERVED");
    });
  });

  describe("늦어진 사건 (할 일 7, F-ESC-08)", () => {
    it(`${STALE_MIN}분 안쪽으로 늦은 1차 사건은 그대로 2차로 넘긴다`, async () => {
      const w = await world({ lateMs: 5 * MIN });

      await sweep();

      expect((await incidentOf(w.incidentId)).status).toBe("NOTIFYING_2ND");
      expect(await eventsOf(w.incidentId, "RESUMED")).toHaveLength(0);
    });

    it(`${STALE_MIN}분 넘게 늦은 1차 사건은 1차 알림을 다시 보내고 단계를 처음부터 잰 뒤, 다음 마감에 2차로 넘긴다`, async () => {
      const w = await world({ lateMs: 11 * MIN });
      const startedAt = await dbNowMs();

      await sweep();

      const restarted = await incidentOf(w.incidentId);
      expect(restarted).toMatchObject({ status: "NOTIFYING_1ST", currentStep: 1, timerPhase: "READ" });
      expect(restarted.timerDueAt!.getTime()).toBeGreaterThanOrEqual(readTimerDueAt(new Date(startedAt), config.alert).getTime() - 1000);
      const firsts = await stepNotes(w.incidentId, 1);
      expect(firsts.map((n) => n.userId)).toEqual([w.first, w.first]);
      expect(firsts[1]!.title).toBe(firsts[0]!.title);
      expect(await stepNotes(w.incidentId, 2)).toHaveLength(0);
      expect((await eventsOf(w.incidentId, "RESUMED"))[0]!.detail).toMatchObject({ reason: "STALE", step: 1, toPhase: "READ" });
      const timers = (await env.db.select().from(outboxMessages)).filter(
        (row) => row.messageType === "ESCALATION_TIMER" && (row.envelope as { incidentId: string }).incidentId === w.incidentId,
      );
      expect(timers.map((row) => (row.envelope as { idempotencyKey: string }).idempotencyKey)).toEqual([`ESCALATION_TIMER:${w.incidentId}:1:READ:1`]);

      // 다시 잰 확인 마감이 지나면(정상 범위로 늦음) 2차로 넘어간다.
      await env.tmp.pool.query("UPDATE incidents SET timer_due_at = now() - interval '5 seconds' WHERE id = $1", [w.incidentId]);
      await sweep();
      expect((await incidentOf(w.incidentId)).status).toBe("NOTIFYING_2ND");
    });

    it("서버가 1시간 꺼졌다 켜지면 점검이 켜지자마자 한 번 돌아 멈춘 단계의 알림부터 다시 보내고 119로 넘기지 않는다(#153 할 일 1)", async () => {
      // 꺼져 있던 동안 마감이 지난 사건: 1차 확인 대기, 2차 조치 대기
      const first = await world({ lateMs: 60 * MIN });
      const second = await world({ lateMs: 60 * MIN, step: 2, phase: "ACTION" });

      // 주기는 길게 두어 켜질 때의 한 번만 돌게 합니다.
      const sweeper = startEscalationSweep({ db: env.db, alert: config.alert, outbox: env.outbox, registry: registryOf(), sendOpsAlert: sendOpsAlert(), logger, intervalSec: 3600 });
      await sweeper.stop();

      expect(await incidentOf(first.incidentId)).toMatchObject({ status: "NOTIFYING_1ST", currentStep: 1, timerPhase: "READ" });
      expect((await stepNotes(first.incidentId, 1)).map((n) => n.userId)).toEqual([first.first, first.first]);
      expect(await stepNotes(first.incidentId, 2)).toHaveLength(0);
      expect(await incidentOf(second.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "READ", escalatedAt: null });
      expect((await stepNotes(second.incidentId, 2)).map((n) => n.userId)).toEqual([second.second, second.second]);
      for (const w of [first, second]) {
        expect(await env.db.select().from(schema.emergencyCalls).where(eq(schema.emergencyCalls.incidentId, w.incidentId))).toHaveLength(0);
        expect(await eventsOf(w.incidentId, "RESUMED")).toHaveLength(1);
        expect((await incidentOf(w.incidentId)).timerDueAt!.getTime()).toBeGreaterThan(await dbNowMs());
      }
    });

    it("30분 늦은 2차 사건도 재확인 없이 119로 가지 않고 2차 알림을 다시 보낸다", async () => {
      const w = await world({ lateMs: 30 * MIN, step: 2, phase: "ACTION" });

      await sweep();

      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "READ", escalatedAt: null });
      expect((await stepNotes(w.incidentId, 2)).map((n) => n.userId)).toEqual([w.second, w.second]);
    });

    it("마감 시각이 마이크로초까지 있는(SQL로 넣은) 사건도 멈춘 단계를 다시 시작한다", async () => {
      const w = await world({ lateMs: 11 * MIN });
      await env.tmp.pool.query("UPDATE incidents SET timer_due_at = now() - interval '11 minutes 0.123456 seconds' WHERE id = $1", [w.incidentId]);

      await sweep();

      expect(await stepNotes(w.incidentId, 1)).toHaveLength(2);
      expect(await eventsOf(w.incidentId, "RESUMED")).toHaveLength(1);
    });

    it(`감지된 지 ${config.alert.resume_limit_hour + 1}시간 지난 사건은 잇지 않고 1·2차와 운영에 한 번만 알린다`, async () => {
      const w = await world({ lateMs: (config.alert.resume_limit_hour + 1) * 60 * MIN - MIN, ageMs: (config.alert.resume_limit_hour + 1) * 60 * MIN });

      await sweep();
      await sweep();

      const after = await incidentOf(w.incidentId);
      expect(after).toMatchObject({ status: "NOTIFYING_1ST", currentStep: 1, timerPhase: null, timerDueAt: null });
      const notResumed = await env.db
        .select({ userId: notifications.userId })
        .from(notifications)
        .where(and(eq(notifications.incidentId, w.incidentId), eq(notifications.type, "INCIDENT_NOT_RESUMED")));
      expect(notResumed.map((n) => n.userId).sort()).toEqual([w.first, w.second].sort());
      expect(await stepNotes(w.incidentId, 2)).toHaveLength(0);
      expect(transport.sent).toHaveLength(1);
      expect(transport.sent[0]).toContain("INCIDENT_STALE_24H");
    });
  });

  describe("접수만 다시 시도 (CALL_RETRY, #292)", () => {
    it("마감이 지난 CALL_RETRY 사건과 접수되지 않은 기록의 사건에 접수를 한 번씩 다시 시도한다", async () => {
      const w = await world({ lateMs: 5 * 1000, step: 2, phase: "CALL_RETRY", status: "ESCALATED_119" });
      const manualResolved = randomUUID();
      const retried: string[] = [];

      const result = await sweep({
        registry: registryOf(retried),
        listUnaccepted: async () => [w.incidentId, manualResolved],
        retryAcceptance: async (id) => void retried.push(id),
      });

      expect(retried).toEqual([w.incidentId, manualResolved]);
      expect(result).toMatchObject({ advanced: 1, retried: 1 });
      expect((await incidentOf(w.incidentId)).status).toBe("ESCALATED_119");
    });

    it("접수를 다시 시도하기 전에 안전 마감을 미뤄, 접수가 아무것도 바꾸지 못해도 다음 점검이 바로 다시 잡지 않는다", async () => {
      const w = await world({ lateMs: 5 * 1000, step: 2, phase: "CALL_RETRY", status: "ESCALATED_119" });
      const retried: string[] = [];

      await sweep({ registry: registryOf(retried) });
      await sweep({ registry: registryOf(retried) });

      expect(retried).toEqual([w.incidentId]);
      const after = await incidentOf(w.incidentId);
      expect(after.timerPhase).toBe("CALL_RETRY");
      expect(after.timerDueAt!.getTime()).toBeGreaterThan(await dbNowMs());
    });

    it("이미 접수된 기록이 있으면 접수를 다시 시도하지 않고 CALL_RETRY를 비운다", async () => {
      const w = await world({ lateMs: 5 * 1000, step: 2, phase: "CALL_RETRY", status: "ESCALATED_119" });
      await env.db.insert(schema.emergencyCalls).values({ incidentId: w.incidentId, trigger: "NO_RESPONSE", payloadEnc: "enc", acceptedAt: new Date() });
      const retried: string[] = [];

      const result = await sweep({ registry: registryOf(retried) });

      expect(retried).toEqual([]);
      expect(result.advanced).toBe(0);
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119", timerPhase: null, timerDueAt: null });
    });

    it("늦은 지 오래된 CALL_RETRY도 잇지 않는 규칙 없이 접수를 다시 시도한다", async () => {
      const w = await world({ lateMs: 2 * 24 * 60 * MIN, step: 2, phase: "CALL_RETRY", status: "ESCALATED_119" });
      const retried: string[] = [];

      await sweep({ registry: registryOf(retried) });

      expect(retried).toEqual([w.incidentId]);
      expect(transport.sent).toHaveLength(0);
    });
  });
});
