import { randomUUID } from "node:crypto";
import type { QueueMessage } from "@ai-care/contracts";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { createLogger } from "../logger.js";
import type { OpsAlertInput, OpsAlertResult } from "../ops-alert/index.js";
import { createChainStepGuard } from "../queue/chain-guard.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createIncident, createRecipient, createUser } from "../queue/test-fixtures.js";
import { createMemoryRedisHub, type RedisLike } from "../realtime/redis.js";
import { recordFrameForJudgment } from "../realtime/skeleton-store.js";
import { POSE_LANDMARKS, type Landmarks } from "@ai-care/contracts";
import { closeCheckTargetOf, createCloseCheckWatch, startCloseCheck } from "./close-check.js";
import { DISPATCH_REASK_MAX_COUNT, replyDispatchCheck, startDispatchCheck } from "./dispatch-check.js";
import { createEmergencyCallAdapters, createEmergencyPhaseRegistry } from "./emergency-registry.js";
import type { RecheckRequester, RecheckVerdict } from "./recheck.js";
import { sweepDueIncidents } from "./sweep.js";

// 이슈 #135: 오탐으로 닫은 뒤 확인(F-INC-10)과 출동 뒤 도착 확인(F-INC-11)을 실제 PostgreSQL로 확인합니다.
// 좌표는 #101의 판정 자료(Redis, 메모리)에 바로 넣고, 재확인 판정은 가짜 요청기로 정합니다. 119와 사건 모드 다시 켜기는 부른 것만 기록합니다.

const { emergencyCalls, incidentEvents, incidents, notifications, outboxMessages, recipientAssignments } = schema;

describe.skipIf(!TEST_DB_URL)("닫은 뒤 확인과 출동 뒤 도착 확인 (#135)", () => {
  let env: QueueTestEnv;
  let clockMs: number;
  let redis: RedisLike;
  let opsAlerts: OpsAlertInput[];
  let reported: string[];
  let modeStarted: string[];
  let published: string[];
  const logger = createLogger({ service: "test", write: () => undefined });

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    clockMs = Date.now();
    redis = createMemoryRedisHub({ now: () => clockMs }).client();
    opsAlerts = [];
    reported = [];
    modeStarted = [];
    published = [];
    await env.tmp.pool.query("UPDATE incidents SET timer_phase = NULL, timer_due_at = NULL");
  });

  const sendOpsAlert = async (input: OpsAlertInput): Promise<OpsAlertResult> => {
    opsAlerts.push(input);
    return { status: "SENT", attempts: 1 };
  };

  /** 긴급 워커의 등록표. 출동 확인 끝 재확인의 판정은 `verdict`로 정합니다. 119 접수 함수 대신 부른 사건을 기록합니다. */
  function registry(options: { verdict?: RecheckVerdict } = {}) {
    const requester: RecheckRequester = {
      publish: async (input) => {
        published.push(input.incidentId);
      },
      judge: async () => options.verdict ?? { result: "UNKNOWN", reason: "NO_VERIFIED_FRAME" },
      end: async () => undefined,
    };
    const { retryAcceptance, reportUnobserved, reportHelp119 } = createEmergencyCallAdapters({ emergencyCall: null, outbox: env.outbox, logger });
    return createEmergencyPhaseRegistry({
      config,
      logger,
      sendOpsAlert,
      requester,
      escalateTo119: async () => {
        throw new Error("이 시험에서는 체인의 119로 가지 않아야 합니다");
      },
      retryAcceptance,
      reportUnobserved,
      recoveryWatch: { isRecovered: async () => false },
      closeCheckWatch: createCloseCheckWatch(redis),
      reportHelp119,
      reportDispatch119: async (incident) => {
        reported.push(incident.id);
      },
      startIncidentMode: async (input) => {
        modeStarted.push(input.incidentId);
      },
    });
  }

  const sweep = (reg: ReturnType<typeof registry>) =>
    sweepDueIncidents({ db: env.db, alert: config.alert, outbox: env.outbox, registry: reg, sendOpsAlert, logger });
  const incidentOf = async (id: string) => (await env.db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const notificationsOf = (incidentId: string) => env.db.select().from(notifications).where(eq(notifications.incidentId, incidentId));
  const eventsOf = async (incidentId: string, kind: "CLOSE_CHECK" | "DISPATCH_CHECK" | "CALL_HOLD" | "RECHECK") =>
    (await env.db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, kind)))).map((e) => e.detail as Record<string, unknown>);
  /** DB 시계. 처리기가 이력에 남기는 시각(`dbNow`)과 같은 시계로 남겨야 이력 순서가 맞습니다(API도 `dbClock`을 씁니다). */
  const dbNow = async () => new Date((await env.tmp.pool.query<{ now: Date }>("select clock_timestamp() as now")).rows[0]!.now);
  /** 마감을 지난 것으로 당깁니다. */
  const makeDue = (incidentId: string) => env.db.update(incidents).set({ timerDueAt: new Date(Date.now() - 1000) }).where(eq(incidents.id, incidentId));

  interface World {
    incidentId: string;
    first: string;
    second: string;
    deviceId: string;
  }

  /** 1·2차가 있는 대상자의 끝난 사건. `closedBy`가 `"FIRST"`·`"SECOND"`면 그 담당자가 닫은 것입니다. */
  async function world(options: { status: "DISMISSED" | "RESOLVED"; closedBy: "FIRST" | "SECOND" | null; closeMethod: "SCREEN_ONLY" | "VISIT" | "PHONE" }): Promise<World> {
    const { agency, user: first } = await createUser(env.db);
    const { user: second } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    await env.db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient.id, userId: second.id, alertPriority: 2 },
    ]);
    const incident = await createIncident(env.db, recipient.id, options.status);
    const closedBy = options.closedBy === "FIRST" ? first.id : options.closedBy === "SECOND" ? second.id : null;
    await env.db
      .update(incidents)
      .set({ currentStep: 1, closedAt: new Date(clockMs - 1000), closedBy, closeMethod: options.closeMethod, chainStoppedAt: new Date(clockMs - 1000) })
      .where(eq(incidents.id, incident.id));
    return { incidentId: incident.id, first: first.id, second: second.id, deviceId: randomUUID() };
  }

  function landmarks(): Landmarks {
    return POSE_LANDMARKS.map((_, i) => [0.5, 0.2 + (i / POSE_LANDMARKS.length) * 0.6, 0]) as Landmarks;
  }

  async function frame(w: World, posture: "LYING" | "SITTING", atMs = clockMs) {
    await recordFrameForJudgment(
      redis,
      { incidentId: w.incidentId, deviceId: w.deviceId, posture, lm: landmarks(), recheckRequestId: null, seq: 1, receivedAtMs: atMs },
      { recoveryHoldSec: config.alert.recovery_hold_sec, frameGapSec: config.alert.unobserved_frame_gap_sec },
    );
  }

  const startClose = (w: World) =>
    env.outbox.transaction(async (ctx) => startCloseCheck(ctx, config.alert, { id: w.incidentId, traceId: "t", currentStep: 1 }, new Date(clockMs - 1000)));
  const startDispatch = (w: World) => env.outbox.transaction(async (ctx) => startDispatchCheck(ctx, config, { id: w.incidentId }, await dbNow()));

  describe("닫은 뒤 확인 (F-INC-10)", () => {
    it("닫을 때 다음 동작을 CLOSE_CHECK, 마감을 recheck_sec 뒤로 두고 타이머를 넣는다", async () => {
      const w = await world({ status: "DISMISSED", closedBy: "FIRST", closeMethod: "SCREEN_ONLY" });
      const started = await startClose(w);
      expect(started).not.toBeNull();
      const incident = await incidentOf(w.incidentId);
      expect(incident.timerPhase).toBe("CLOSE_CHECK");
      expect(incident.timerDueAt!.getTime() - (clockMs - 1000)).toBe(config.alert.recheck_sec * 1000);
      const timers = (await env.db.select().from(outboxMessages)).filter(
        (row) => row.messageType === "ESCALATION_TIMER" && (row.envelope as QueueMessage).incidentId === w.incidentId,
      );
      expect(timers.map((t) => (t.envelope as Extract<QueueMessage, { type: "ESCALATION_TIMER" }>).payload.phase)).toEqual(["CLOSE_CHECK"]);
    });

    it("1차가 화면만 보고 닫고 누운 좌표가 들어오면 2차에게 긴급, 1차에게 일반 알림이 간다", async () => {
      const w = await world({ status: "DISMISSED", closedBy: "FIRST", closeMethod: "SCREEN_ONLY" });
      await startClose(w);
      await frame(w, "LYING");
      await makeDue(w.incidentId);
      await sweep(registry());

      const rows = await notificationsOf(w.incidentId);
      expect(rows.filter((n) => n.channel === "EMERGENCY").map((n) => [n.userId, n.type, n.step])).toEqual([[w.second, "INCIDENT_CLOSE_CHECK", null]]);
      expect(rows.filter((n) => n.channel === "GENERAL").map((n) => [n.userId, n.type])).toEqual([[w.first, "INCIDENT_CLOSE_CHECK"]]);
      expect((await incidentOf(w.incidentId)).timerPhase).toBeNull();
      expect((await incidentOf(w.incidentId)).status).toBe("DISMISSED");
      expect((await eventsOf(w.incidentId, "CLOSE_CHECK")).map((d) => d.stage)).toEqual(["STARTED", "ALERTED"]);
    });

    it("좌표가 들어오지 않아도 알린다", async () => {
      const w = await world({ status: "DISMISSED", closedBy: "FIRST", closeMethod: "SCREEN_ONLY" });
      await startClose(w);
      await makeDue(w.incidentId);
      await sweep(registry());
      expect((await notificationsOf(w.incidentId)).filter((n) => n.channel === "EMERGENCY").map((n) => n.userId)).toEqual([w.second]);
    });

    it("앉거나 선 좌표만 들어오면 알리지 않는다", async () => {
      const w = await world({ status: "DISMISSED", closedBy: "FIRST", closeMethod: "SCREEN_ONLY" });
      await startClose(w);
      await frame(w, "SITTING");
      await makeDue(w.incidentId);
      await sweep(registry());
      expect(await notificationsOf(w.incidentId)).toHaveLength(0);
      expect((await incidentOf(w.incidentId)).timerPhase).toBeNull();
      expect((await eventsOf(w.incidentId, "CLOSE_CHECK")).map((d) => d.stage)).toEqual(["STARTED", "UPRIGHT"]);
    });

    it("닫기 전에 앉았던 좌표는 세지 않는다", async () => {
      const w = await world({ status: "DISMISSED", closedBy: "FIRST", closeMethod: "SCREEN_ONLY" });
      await startClose(w);
      await frame(w, "SITTING", clockMs - 60_000);
      await makeDue(w.incidentId);
      await sweep(registry());
      expect((await notificationsOf(w.incidentId)).filter((n) => n.channel === "EMERGENCY")).toHaveLength(1);
    });

    it("2차가 닫았으면 1차, 본인이 닫았으면(닫은 사람이 담당자 아님) 1차에게 가고 일반 알림은 담당자가 닫았을 때만 간다", async () => {
      const bySecond = await world({ status: "DISMISSED", closedBy: "SECOND", closeMethod: "SCREEN_ONLY" });
      const bySelf = await world({ status: "DISMISSED", closedBy: null, closeMethod: "SCREEN_ONLY" });
      for (const w of [bySecond, bySelf]) {
        await startClose(w);
        await makeDue(w.incidentId);
      }
      await sweep(registry());
      const second = await notificationsOf(bySecond.incidentId);
      expect(second.filter((n) => n.channel === "EMERGENCY").map((n) => n.userId)).toEqual([bySecond.first]);
      expect(second.filter((n) => n.channel === "GENERAL").map((n) => n.userId)).toEqual([bySecond.second]);
      const self = await notificationsOf(bySelf.incidentId);
      expect(self.filter((n) => n.channel === "EMERGENCY").map((n) => n.userId)).toEqual([bySelf.first]);
      expect(self.filter((n) => n.channel === "GENERAL")).toHaveLength(0);
    });

    it("그 사이 119 신고로 RESOLVED가 된 사건은 알리지 않고 다음 동작만 비운다", async () => {
      const w = await world({ status: "DISMISSED", closedBy: "FIRST", closeMethod: "SCREEN_ONLY" });
      await startClose(w);
      await env.db.update(incidents).set({ status: "RESOLVED", closeMethod: "CALL_119" }).where(eq(incidents.id, w.incidentId));
      await makeDue(w.incidentId);
      await sweep(registry());
      expect(await notificationsOf(w.incidentId)).toHaveLength(0);
      expect((await incidentOf(w.incidentId)).timerPhase).toBeNull();
    });

    it("아무도 답하지 않아도 119로 가지 않고, 마감 뒤 다시 점검해도 알림이 늘지 않는다", async () => {
      const w = await world({ status: "DISMISSED", closedBy: "FIRST", closeMethod: "SCREEN_ONLY" });
      await startClose(w);
      await makeDue(w.incidentId);
      await sweep(registry());
      await sweep(registry());
      expect(await notificationsOf(w.incidentId)).toHaveLength(2);
      expect(reported).toEqual([]);
    });

    it("닫은 뒤 확인을 받을 담당자 고르기", () => {
      expect(closeCheckTargetOf({ first: "a", second: "b" }, "a")).toBe("b");
      expect(closeCheckTargetOf({ first: "a", second: "b" }, "b")).toBe("a");
      expect(closeCheckTargetOf({ first: "a", second: "b" }, null)).toBe("a");
      expect(closeCheckTargetOf({ first: "a", second: null }, "a")).toBeNull();
    });
  });

  describe("출동 뒤 도착 확인 (F-INC-11)", () => {
    it("현장 출동으로 끝내면 다음 동작을 DISPATCH_CHECK, 마감을 dispatch_check_min 뒤로 둔다(타이머 메시지 없이 주기 점검)", async () => {
      const w = await world({ status: "RESOLVED", closedBy: "FIRST", closeMethod: "VISIT" });
      const started = await startDispatch(w);
      expect(started).not.toBeNull();
      const incident = await incidentOf(w.incidentId);
      expect(incident.timerPhase).toBe("DISPATCH_CHECK");
      expect(incident.dispatchCheckCount).toBe(0);
      const timers = (await env.db.select().from(outboxMessages)).filter(
        (row) => row.messageType === "ESCALATION_TIMER" && (row.envelope as QueueMessage).incidentId === w.incidentId,
      );
      expect(timers).toHaveLength(0);
    });

    it("30분 동안 결과 입력이 없으면 조치한 본인에게 '도착하셨나요?'를 묻고 답 마감을 dispatch_reply_min 뒤로 둔다", async () => {
      const w = await world({ status: "RESOLVED", closedBy: "FIRST", closeMethod: "VISIT" });
      await startDispatch(w);
      await makeDue(w.incidentId);
      await sweep(registry());
      const rows = await notificationsOf(w.incidentId);
      expect(rows.map((n) => [n.userId, n.type, n.channel, n.step])).toEqual([[w.first, "DISPATCH_CHECK", "EMERGENCY", null]]);
      const incident = await incidentOf(w.incidentId);
      expect(incident.timerPhase).toBe("DISPATCH_CHECK");
      expect(incident.timerDueAt!.getTime()).toBeGreaterThan(Date.now() + (config.incident.dispatch_reply_min * 60 - 10) * 1000);
      expect((await eventsOf(w.incidentId, "DISPATCH_CHECK")).map((d) => d.stage)).toEqual(["STARTED", "ASKED"]);
    });

    it("결과를 입력했으면 묻지 않고 끝낸다", async () => {
      const w = await world({ status: "RESOLVED", closedBy: "FIRST", closeMethod: "VISIT" });
      await startDispatch(w);
      await env.db.update(incidents).set({ outcome: "REAL_FALL", outcomeBy: w.first, outcomeAt: new Date() }).where(eq(incidents.id, w.incidentId));
      await makeDue(w.incidentId);
      await sweep(registry());
      expect(await notificationsOf(w.incidentId)).toHaveLength(0);
      expect((await incidentOf(w.incidentId)).timerPhase).toBeNull();
    });

    it("'가는 중'이면 30분 뒤 다시 묻고, 다시 묻기 2번 뒤 세 번째로 물을 때가 되면 묻지 않고 119 보류로 간다", async () => {
      const w = await world({ status: "RESOLVED", closedBy: "FIRST", closeMethod: "VISIT" });
      await startDispatch(w);
      for (let i = 0; i <= DISPATCH_REASK_MAX_COUNT; i += 1) {
        await makeDue(w.incidentId);
        await sweep(registry());
        const replied = await env.outbox.transaction(async (ctx) => {
          const incident = await incidentOf(w.incidentId);
          return replyDispatchCheck(ctx, { config, logger, sendOpsAlert }, incident, "ON_THE_WAY", await dbNow());
        });
        expect(replied.kind).toBe("ACCEPTED");
        expect(replied.kind === "ACCEPTED" && replied.nextCheckAt).toBeTruthy();
      }
      expect((await incidentOf(w.incidentId)).dispatchCheckCount).toBe(DISPATCH_REASK_MAX_COUNT + 1);
      await makeDue(w.incidentId);
      await sweep(registry());
      const asks = (await notificationsOf(w.incidentId)).filter((n) => n.type === "DISPATCH_CHECK");
      expect(asks).toHaveLength(DISPATCH_REASK_MAX_COUNT + 1);
      const incident = await incidentOf(w.incidentId);
      expect(incident.timerPhase).toBe("CALL_HOLD");
      expect(incident.callHoldReason).toBe("DISPATCH_NO_REPLY");
      expect((await eventsOf(w.incidentId, "CALL_HOLD")).map((d) => d.cause)).toEqual(["REASK_LIMIT"]);
    });

    it("5분 안에 답이 없으면 119 보류: 1·2차 동시 긴급 알림(step 2), 운영 알림, 보류 끝 재확인 타이머", async () => {
      const w = await world({ status: "RESOLVED", closedBy: "FIRST", closeMethod: "VISIT" });
      await startDispatch(w);
      await makeDue(w.incidentId);
      await sweep(registry());
      await makeDue(w.incidentId);
      await sweep(registry());

      const incident = await incidentOf(w.incidentId);
      expect(incident.status).toBe("RESOLVED");
      expect(incident.timerPhase).toBe("CALL_HOLD");
      expect(incident.callHoldReason).toBe("DISPATCH_NO_REPLY");
      const holds = (await notificationsOf(w.incidentId)).filter((n) => n.type === "INCIDENT_STEP");
      expect(holds.map((n) => [n.userId, n.step]).sort()).toEqual([[w.first, 2], [w.second, 2]].sort());
      expect(opsAlerts.map((a) => [a.kind, a.reason])).toEqual([["CALL_HOLD_ENTERED", "DISPATCH_NO_REPLY"]]);

      // 끝난 사건이어도 보류 알림은 체인 단계 확인에 막히지 않습니다.
      const guard = createChainStepGuard(env.db);
      const pushes = (await env.db.select().from(outboxMessages)).filter(
        (row) => row.messageType === "PUSH_SEND" && holds.some((h) => JSON.stringify(row.envelope).includes(h.id)),
      );
      expect(pushes).toHaveLength(2);
      for (const push of pushes) {
        expect(await guard(push.envelope as QueueMessage)).toBe(true);
      }
      const holdTimers = (await env.db.select().from(outboxMessages)).filter(
        (row) => row.messageType === "ESCALATION_TIMER" && (row.envelope as Extract<QueueMessage, { type: "ESCALATION_TIMER" }>).payload.phase === "CALL_HOLD" && (row.envelope as QueueMessage).incidentId === w.incidentId,
      );
      expect(holdTimers).toHaveLength(1);
    });

    it("'못 감'이면 바로 119 보류로 간다. 기다리는 질문이 없으면 답을 받지 않는다", async () => {
      const w = await world({ status: "RESOLVED", closedBy: "FIRST", closeMethod: "VISIT" });
      await startDispatch(w);
      const early = await env.outbox.transaction(async (ctx) => replyDispatchCheck(ctx, { config, logger, sendOpsAlert }, await incidentOf(w.incidentId), "ARRIVED", await dbNow()));
      expect(early.kind).toBe("NOT_PENDING");
      await makeDue(w.incidentId);
      await sweep(registry());
      const replied = await env.outbox.transaction(async (ctx) => replyDispatchCheck(ctx, { config, logger, sendOpsAlert }, await incidentOf(w.incidentId), "CANNOT_GO", await dbNow()));
      expect(replied.kind).toBe("ACCEPTED");
      if (replied.kind === "ACCEPTED") {
        await replied.afterCommit?.();
      }
      expect((await incidentOf(w.incidentId)).timerPhase).toBe("CALL_HOLD");
      expect((await eventsOf(w.incidentId, "CALL_HOLD")).map((d) => d.cause)).toEqual(["CANNOT_GO"]);
      expect(opsAlerts.map((a) => a.reason)).toEqual(["DISPATCH_NO_REPLY"]);
    });

    it("'도착함'이면 출동 확인을 끝낸다", async () => {
      const w = await world({ status: "RESOLVED", closedBy: "FIRST", closeMethod: "VISIT" });
      await startDispatch(w);
      await makeDue(w.incidentId);
      await sweep(registry());
      await env.outbox.transaction(async (ctx) => replyDispatchCheck(ctx, { config, logger, sendOpsAlert }, await incidentOf(w.incidentId), "ARRIVED", await dbNow()));
      expect((await incidentOf(w.incidentId)).timerPhase).toBeNull();
      await sweep(registry());
      expect((await notificationsOf(w.incidentId)).filter((n) => n.type === "DISPATCH_CHECK")).toHaveLength(1);
    });

    /** 답이 없어 119 보류에 들어간 사건. 보류 마감을 지난 것으로 당겨 둡니다. */
    async function heldWorld(): Promise<World> {
      const w = await world({ status: "RESOLVED", closedBy: "FIRST", closeMethod: "VISIT" });
      await startDispatch(w);
      await makeDue(w.incidentId);
      await sweep(registry());
      await makeDue(w.incidentId);
      await sweep(registry());
      await makeDue(w.incidentId);
      return w;
    }

    it("보류가 끝나면 재확인을 시작하고 사건 모드를 다시 켠다", async () => {
      const w = await heldWorld();
      await sweep(registry());
      const incident = await incidentOf(w.incidentId);
      expect(incident.timerPhase).toBe("RECHECK");
      expect(incident.recheckRequestId).not.toBeNull();
      expect(published).toEqual([w.incidentId]);
      expect(modeStarted).toEqual([w.incidentId]);
    });

    it("재확인 좌표가 누움이면 119(모의)로 넘기고 사건은 RESOLVED 그대로다", async () => {
      const w = await heldWorld();
      await sweep(registry());
      await makeDue(w.incidentId);
      await sweep(registry({ verdict: { result: "DANGER_PERSISTS", reason: "NOT_UPRIGHT" } }));
      expect(reported).toEqual([w.incidentId]);
      const incident = await incidentOf(w.incidentId);
      expect(incident.status).toBe("RESOLVED");
      expect(incident.timerPhase).toBeNull();
      expect(incident.recheckResult).toBe("DANGER_PERSISTS");
      expect(incident.callHoldReason).toBe("DISPATCH_NO_REPLY");
    });

    it("재확인에서 앉거나 서 있으면 119 없이 조치한 본인에게 결과 입력만 일반 알림으로 요청한다", async () => {
      const w = await heldWorld();
      await sweep(registry());
      await makeDue(w.incidentId);
      await sweep(registry({ verdict: { result: "RECOVERED", reason: "RECOVERED" } }));
      expect(reported).toEqual([]);
      const general = (await notificationsOf(w.incidentId)).filter((n) => n.channel === "GENERAL");
      expect(general.map((n) => [n.userId, n.type])).toEqual([[w.first, "DISPATCH_CHECK"]]);
    });

    it("재확인에서 사람이 보이지 않으면 119 없이 2차와 운영에 알린다", async () => {
      const w = await heldWorld();
      await sweep(registry());
      await makeDue(w.incidentId);
      opsAlerts = [];
      await sweep(registry({ verdict: { result: "UNKNOWN", reason: "NO_VERIFIED_FRAME" } }));
      expect(reported).toEqual([]);
      const unseen = (await notificationsOf(w.incidentId)).filter((n) => n.type === "DISPATCH_CHECK" && n.step === null && n.userId === w.second);
      expect(unseen).toHaveLength(1);
      expect(unseen[0]!.channel).toBe("EMERGENCY");
      expect(opsAlerts.map((a) => [a.kind, a.reason])).toEqual([["AUTO_CALL_NOT_ELIGIBLE", "DISPATCH_NOT_VISIBLE"]]);
      expect((await incidentOf(w.incidentId)).timerPhase).toBeNull();
    });

    it("119 접수 기록이 있는 사건(119 신고로 끝남)은 묻지 않는다", async () => {
      const w = await world({ status: "RESOLVED", closedBy: "FIRST", closeMethod: "VISIT" });
      await startDispatch(w);
      await env.db.insert(emergencyCalls).values({ incidentId: w.incidentId, trigger: "NO_RESPONSE", payloadEnc: "test-only" });
      await makeDue(w.incidentId);
      await sweep(registry());
      expect(await notificationsOf(w.incidentId)).toHaveLength(0);
      expect((await incidentOf(w.incidentId)).timerPhase).toBeNull();
    });
  });
});
