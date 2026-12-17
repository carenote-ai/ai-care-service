import { randomUUID } from "node:crypto";
import type { EscalationPhase, IncidentStatus } from "@ai-care/contracts";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { createLogger } from "../logger.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createRecipient, createUser } from "../queue/test-fixtures.js";
import { createMemoryRedisHub, type RedisLike } from "../realtime/redis.js";
import { recordFrameForJudgment, storePostureSummary } from "../realtime/skeleton-store.js";
import { createEscalationPhaseRegistry, runEscalationPhase } from "./phase-registry.js";
import { confirmIncidentState, createUnobservedHandlers, runUnobservedCheck, type UnobservedCheckDeps } from "./unobserved.js";

// 이슈 #129 완료 조건을 실제 PostgreSQL과 메모리 Redis로 확인합니다. 시간을 기다리지 않고 좌표의 받은 시각과 사건의 받은 시각을 과거로 넣습니다.

const { incidentEvents, incidents, notifications, outboxMessages, recipientAssignments } = schema;
const A = config.alert;
const SEC = 1000;

describe.skipIf(!TEST_DB_URL)("상태를 볼 수 없음 (#129)", () => {
  let env: QueueTestEnv;
  let redis: RedisLike;
  const logger = createLogger({ service: "test", write: () => undefined });

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    redis = createMemoryRedisHub().client();
    // 다른 시험의 사건이 점검 대상에 섞이지 않게 끝냅니다.
    await env.tmp.pool.query("UPDATE incidents SET status = 'RESOLVED', closed_at = now(), timer_phase = NULL, timer_due_at = NULL WHERE status IN ('NOTIFYING_1ST', 'NOTIFYING_2ND')");
  });

  const check = (overrides: Partial<UnobservedCheckDeps> = {}) =>
    runUnobservedCheck({ db: env.db, outbox: env.outbox, redis, alert: A, logger, isWithinGrace: () => false, ...overrides });

  interface World {
    incidentId: string;
    first: string;
    second: string;
    traceId: string;
  }

  /** 낙상 사건 하나. 서버가 `receivedSecAgo`초 전에 받았고, 단계·다음 동작은 인자대로, 마감은 지금보다 `dueInSec`초 뒤입니다. */
  async function world(
    options: { receivedSecAgo: number; step?: 1 | 2; phase?: EscalationPhase; status?: IncidentStatus; dueInSec?: number; type?: "FALL" | "HELP_REQUEST"; mockBy?: boolean } = {
      receivedSecAgo: 40,
    },
  ): Promise<World> {
    const step = options.step ?? 1;
    const { agency, user: first } = await createUser(env.db);
    const { user: second } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    await env.db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient.id, userId: second.id, alertPriority: 2 },
    ]);
    const now = Date.now();
    const receivedAt = new Date(now - options.receivedSecAgo * SEC);
    const traceId = `trace-${randomUUID()}`;
    const [incident] = await env.db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261210-${randomUUID().slice(0, 8)}`,
        recipientId: recipient.id,
        type: options.type ?? "FALL",
        status: options.status ?? (step === 1 ? "NOTIFYING_1ST" : "NOTIFYING_2ND"),
        escalationMode: "CHAIN",
        isTest: true,
        traceId,
        sourceEventId: randomUUID(),
        detectedAt: receivedAt,
        receivedAt,
        currentStep: step,
        stepEnteredAt: receivedAt,
        timerPhase: options.phase ?? "READ",
        timerDueAt: new Date(now + (options.dueInSec ?? 30) * SEC),
        ...(options.mockBy ? { mockFallScenario: "LYING" as const, mockFallRequestedBy: first.id } : {}),
      })
      .returning();
    return { incidentId: incident!.id, first: first.id, second: second.id, traceId };
  }

  /** `deviceId` 카메라가 `fromSecAgo`초 전부터 `toSecAgo`초 전까지 0.2초마다 좌표를 보냈다고 둡니다. */
  async function frames(incidentId: string, deviceId: string, fromSecAgo: number, toSecAgo: number): Promise<void> {
    const now = Date.now();
    for (let at = now - fromSecAgo * SEC; at <= now - toSecAgo * SEC; at += 200) {
      await recordFrameForJudgment(
        redis,
        { incidentId, deviceId, posture: "LYING", lm: null, recheckRequestId: null, seq: 0, receivedAtMs: at },
        { recoveryHoldSec: A.recovery_hold_sec, frameGapSec: A.unobserved_frame_gap_sec },
      );
    }
  }

  const incidentOf = async (id: string) => (await env.db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const unobservedNotes = (incidentId: string) =>
    env.db
      .select({ userId: notifications.userId, step: notifications.step })
      .from(notifications)
      .where(and(eq(notifications.incidentId, incidentId), eq(notifications.type, "INCIDENT_UNOBSERVED")));
  const timerKeys = async (incidentId: string) =>
    (await env.db.select().from(outboxMessages))
      .filter((row) => row.messageType === "ESCALATION_TIMER" && (row.envelope as { incidentId: string }).incidentId === incidentId)
      .map((row) => (row.envelope as { idempotencyKey: string }).idempotencyKey);

  describe("들어감 (완료 조건 1·5)", () => {
    it(`모든 카메라의 좌표가 ${A.unobserved_confirm_sec}초 없으면 1·2차에게 동시에 알리고 NOTIFYING_2ND·UNOBSERVED가 된다`, async () => {
      const w = await world({ receivedSecAgo: 60 });
      await frames(w.incidentId, randomUUID(), 50, A.unobserved_confirm_sec + 1);
      await frames(w.incidentId, randomUUID(), 50, A.unobserved_confirm_sec + 5);
      const before = Date.now();

      const result = await check();

      expect(result).toMatchObject({ entered: 1, released: 0, failed: 0 });
      const after = await incidentOf(w.incidentId);
      expect(after).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "UNOBSERVED" });
      expect(after.timerDueAt!.getTime()).toBeGreaterThanOrEqual(before + A.unobserved_action_sec * SEC - 2 * SEC);
      expect((await unobservedNotes(w.incidentId)).sort((a, b) => a.step! - b.step!)).toEqual([
        { userId: w.first, step: 1 },
        { userId: w.second, step: 2 },
      ]);
      expect(await timerKeys(w.incidentId)).toEqual([`ESCALATION_TIMER:${w.incidentId}:2:UNOBSERVED`]);
      const [event] = await env.db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, w.incidentId), eq(incidentEvents.kind, "UNOBSERVED")));
      expect(event!.detail).toMatchObject({ reason: "NO_COORDINATES", fromStep: 1, toStep: 2 });
    });

    it("좌표를 한 번도 받지 못한 사건도 받은 지 30초가 지나면 들어간다", async () => {
      const w = await world({ receivedSecAgo: A.unobserved_confirm_sec + 1 });

      await check();

      expect((await incidentOf(w.incidentId)).timerPhase).toBe("UNOBSERVED");
    });

    it("좌표는 없어도 감지 폰의 자세 요약이 40초 안에 왔고 사람이 보이면 들어가지 않는다(요약으로 판정, F-ESC-11)", async () => {
      const w = await world({ receivedSecAgo: 60 });
      await storePostureSummary(redis, w.incidentId, { deviceId: randomUUID(), requestId: null, posture: "LYING", receivedAtMs: Date.now() - 20 * SEC });

      const result = await check();

      expect(result.entered).toBe(0);
      expect((await incidentOf(w.incidentId)).timerPhase).toBe("READ");
    });

    it("요약이 사람 안 보임뿐이거나 40초가 넘었으면 둘 다 없는 것이라 들어간다", async () => {
      const notVisible = await world({ receivedSecAgo: 60 });
      await storePostureSummary(redis, notVisible.incidentId, { deviceId: randomUUID(), requestId: null, posture: "NOT_VISIBLE", receivedAtMs: Date.now() - 5 * SEC });
      const old = await world({ receivedSecAgo: 60 });
      await storePostureSummary(redis, old.incidentId, { deviceId: randomUUID(), requestId: null, posture: "LYING", receivedAtMs: Date.now() - (A.recheck_summary_stale_sec + 5) * SEC });

      const result = await check();

      expect(result.entered).toBe(2);
    });

    it("카메라 2대 중 1대만 좌표가 들어와도 들어가지 않는다", async () => {
      const w = await world({ receivedSecAgo: 60 });
      await frames(w.incidentId, randomUUID(), 50, 40);
      await frames(w.incidentId, randomUUID(), 5, 0);

      const result = await check();

      expect(result.entered).toBe(0);
      expect((await incidentOf(w.incidentId)).timerPhase).toBe("READ");
    });

    it("서버가 켜진 뒤 유예 중, 받은 지 30초 안, 모의 낙상, 낙상이 아닌 사건, 119 보류 중인 사건은 들어가지 않는다", async () => {
      const grace = await world({ receivedSecAgo: 60 });
      expect((await check({ isWithinGrace: () => true })).entered).toBe(0);
      expect((await incidentOf(grace.incidentId)).timerPhase).toBe("READ");

      const fresh = await world({ receivedSecAgo: A.unobserved_confirm_sec - 5 });
      const mock = await world({ receivedSecAgo: 60, mockBy: true });
      const help = await world({ receivedSecAgo: 60, type: "HELP_REQUEST" });
      const hold = await world({ receivedSecAgo: 60, step: 2, phase: "CALL_HOLD" });
      await env.tmp.pool.query("UPDATE incidents SET timer_phase = NULL WHERE id = $1", [grace.incidentId]);

      expect((await check()).entered).toBe(0);
      for (const w of [fresh, mock, help]) {
        expect((await incidentOf(w.incidentId)).timerPhase).toBe("READ");
      }
      expect((await incidentOf(hold.incidentId)).timerPhase).toBe("CALL_HOLD");
    });

    it("재확인 중인 2차 사건도 들어가고, 진행 중인 재확인은 판정 불가로 끝낸다(좌표를 재확인 검사로만 받지 않게)", async () => {
      const w = await world({ receivedSecAgo: 120, step: 2, phase: "RECHECK" });
      await env.tmp.pool.query("UPDATE incidents SET recheck_request_id = 'req-1', recheck_started_at = now() WHERE id = $1", [w.incidentId]);

      await check();

      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "UNOBSERVED", recheckRequestId: "req-1", recheckResult: "UNKNOWN" });
      expect(await unobservedNotes(w.incidentId)).toHaveLength(2);
    });

    it("점검이 여러 곳에서 동시에 돌아도 알림은 한 번씩이다", async () => {
      const w = await world({ receivedSecAgo: 60 });
      const other = env.another();

      const results = await Promise.all([check(), check({ outbox: other.outbox }), check()]);
      await other.close();

      expect(results.reduce((sum, r) => sum + r.entered, 0)).toBe(1);
      expect(await unobservedNotes(w.incidentId)).toHaveLength(2);
    });
  });

  describe("풀림 (완료 조건 3·4)", () => {
    it(`좌표가 ${A.unobserved_release_sec}초 이상 이어서 들어오면 2차 조치 대기로 돌아가고 마감을 새로 잰다`, async () => {
      const w = await world({ receivedSecAgo: 60 });
      await check();
      const device = randomUUID();
      await frames(w.incidentId, device, A.unobserved_release_sec + 1, 0);
      const before = Date.now();

      const result = await check();

      expect(result.released).toBe(1);
      const after = await incidentOf(w.incidentId);
      expect(after).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "ACTION" });
      expect(after.timerDueAt!.getTime()).toBeGreaterThanOrEqual(before + A.action_timeout_sec * SEC - 2 * SEC);
      expect(await timerKeys(w.incidentId)).toContain(`ESCALATION_TIMER:${w.incidentId}:2:ACTION:2`);
    });

    it("지금 시각은 Redis 시계로 잰다(워커 시계가 좌표를 찍은 Redis 시계와 어긋나도 풀린다)", async () => {
      const hub = createMemoryRedisHub({ now: () => Date.now() - 5 * SEC });
      redis = hub.client();
      const w = await world({ receivedSecAgo: 60 });
      await check();
      // 좌표의 받은 시각은 Redis 시계(5초 느림) 기준입니다.
      await frames(w.incidentId, randomUUID(), A.unobserved_release_sec + 6, 5);

      expect((await check()).released).toBe(1);
    });

    it("좌표가 10초보다 짧게 들어왔거나, 들어오다 다시 끊겼으면 풀지 않는다", async () => {
      const w = await world({ receivedSecAgo: 60 });
      await check();
      await frames(w.incidentId, randomUUID(), A.unobserved_release_sec - 3, 0);
      await frames(w.incidentId, randomUUID(), 30, 15);

      expect((await check()).released).toBe(0);
      expect((await incidentOf(w.incidentId)).timerPhase).toBe("UNOBSERVED");
    });

    it("상태 확인됨이면 회복 확인 대기로 바꿔 체인을 멈추고 회복 통보는 보내지 않는다", async () => {
      const w = await world({ receivedSecAgo: 60 });
      await check();

      const result = await env.outbox.transaction(async (ctx) => {
        const [incident] = await ctx.tx.select().from(incidents).where(eq(incidents.id, w.incidentId)).for("update");
        return confirmIncidentState(ctx, { alert: A }, { incident: incident!, userId: w.first, now: new Date() });
      });

      expect(result.kind).toBe("CONFIRMED");
      const after = await incidentOf(w.incidentId);
      expect(after).toMatchObject({ status: "RECOVERY_PENDING", timerPhase: "RECOVERY_RENOTICE" });
      expect(after.chainStoppedAt).toBeInstanceOf(Date);
      const recovered = await env.db.select().from(notifications).where(and(eq(notifications.incidentId, w.incidentId), eq(notifications.type, "INCIDENT_RECOVERED")));
      expect(recovered).toHaveLength(0);
    });

    it("상태를 볼 수 없음이 아닌 사건에는 상태 확인됨이 아무것도 바꾸지 않는다", async () => {
      const w = await world({ receivedSecAgo: 5 });
      const before = await incidentOf(w.incidentId);

      const result = await env.outbox.transaction(async (ctx) => confirmIncidentState(ctx, { alert: A }, { incident: before, userId: w.first, now: new Date() }));

      expect(result.kind).toBe("NOT_UNOBSERVED");
      expect(await incidentOf(w.incidentId)).toEqual(before);
    });
  });

  describe("마감 (완료 조건 2)", () => {
    const run = (incidentId: string, reported: string[]) =>
      env.outbox.transaction((ctx) =>
        runEscalationPhase(ctx, createEscalationPhaseRegistry(createUnobservedHandlers({ alert: A, logger, reportUnobserved: async (i) => void reported.push(i.id) })), {
          incidentId,
        }),
      );

    it("마감이 지나도록 조치·풀림이 없으면 재확인 없이 119 접수로 넘긴다(커밋 뒤 한 번)", async () => {
      const w = await world({ receivedSecAgo: 60 });
      await check();
      await env.tmp.pool.query("UPDATE incidents SET timer_due_at = now() - interval '2 seconds' WHERE id = $1", [w.incidentId]);
      const reported: string[] = [];

      const result = await run(w.incidentId, reported);
      if (result.kind === "ADVANCED") await result.afterCommit?.();
      const again = await run(w.incidentId, reported);

      expect(result.kind).toBe("ADVANCED");
      expect(again).toMatchObject({ kind: "DISCARDED", reason: "NOT_DUE" });
      expect(reported).toEqual([w.incidentId]);
      expect((await incidentOf(w.incidentId)).recheckRequestId ?? null).toBeNull();
    });

    it(`마감에서 ${A.stale_message_min}분 넘게 늦었으면 119로 가지 않고 알림을 다시 보내 기다림을 처음부터 잰다`, async () => {
      const w = await world({ receivedSecAgo: 60 });
      await check();
      await env.tmp.pool.query("UPDATE incidents SET timer_due_at = now() - interval '11 minutes' WHERE id = $1", [w.incidentId]);
      const reported: string[] = [];

      const result = await run(w.incidentId, reported);

      expect(result.kind).toBe("ADVANCED");
      expect(reported).toEqual([]);
      expect(await unobservedNotes(w.incidentId)).toHaveLength(4);
      expect((await incidentOf(w.incidentId)).timerDueAt!.getTime()).toBeGreaterThan(Date.now());
      expect(await timerKeys(w.incidentId)).toContain(`ESCALATION_TIMER:${w.incidentId}:2:UNOBSERVED:1`);
    });
  });
});
