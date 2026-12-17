import { randomUUID } from "node:crypto";
import { POSE_LANDMARKS, type IncidentStatus, type Landmarks } from "@ai-care/contracts";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuditLog } from "../audit/log.js";
import { createFieldCipher } from "../crypto/field-cipher.js";
import { createAuditStore } from "../db/audit-store.js";
import * as schema from "../db/schema/index.js";
import { createEmergencyCall, emergencyCallPolicyFromConfig } from "../emergency-call/report.js";
import { FakeMock119Transport } from "../emergency-call/webhook.js";
import { createLogger } from "../logger.js";
import { createPgDedupe } from "../ops-alert/dedupe.js";
import { createOpsAlerter } from "../ops-alert/send.js";
import { FakeOpsAlertTransport } from "../ops-alert/transport.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createIncident, createRecipient, createUser } from "../queue/test-fixtures.js";
import { createMemoryRedisHub, type RedisLike } from "../realtime/redis.js";
import { recordFrameForJudgment } from "../realtime/skeleton-store.js";
import { createEmergencyCallAdapters, createEmergencyPhaseRegistry } from "./emergency-registry.js";
import { runEscalationPhase } from "./phase-registry.js";
import type { RecheckRequester, RecheckVerdict } from "./recheck.js";
import { closeRecoveryPending, createRecoveryApplier, createRecoveryWatch, type RecoveryWatch } from "./recovery.js";
import { sweepDueIncidents } from "./sweep.js";

// 이슈 #109 회복 판정과 회복 확인 대기(명세 03 F-ESC-05)를 실제 PostgreSQL로 확인합니다.
// 좌표는 #101의 판정 자료(Redis, 메모리)에 바로 넣고, 받은 시각은 시험의 서버 시계(`clockMs`)입니다. 119는 가짜 웹훅입니다.

const { emergencyCalls, guardians, incidentEvents, incidents, notifications, recipientAssignments, recipients } = schema;

describe.skipIf(!TEST_DB_URL)("회복 판정과 회복 확인 대기 (#109)", () => {
  let env: QueueTestEnv;
  let clockMs: number;
  let redis: RedisLike;
  let opsTransport: FakeOpsAlertTransport;
  let mock119: FakeMock119Transport;
  const logger = createLogger({ service: "test", write: () => undefined });
  const key = new Uint8Array(32).fill(7);
  const cipher = createFieldCipher({ kind: "local", service: "worker", key });

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    clockMs = Date.now();
    redis = createMemoryRedisHub({ now: () => clockMs }).client();
    opsTransport = new FakeOpsAlertTransport(logger);
    mock119 = new FakeMock119Transport(logger);
    await env.tmp.pool.query("UPDATE incidents SET timer_phase = NULL, timer_due_at = NULL");
  });

  const sendOpsAlert = () =>
    createOpsAlerter({ transport: opsTransport, dedupe: createPgDedupe(env.tmp.pool), logger, policy: { attempts: 1, delaysSec: [], timeoutSec: 1 } });
  const emergency = () =>
    createEmergencyCall({
      policy: emergencyCallPolicyFromConfig(config),
      transport: mock119,
      cipher,
      audit: createAuditLog({ store: createAuditStore(env.db) }),
      auditTimeoutMs: config.audit.fallback_save_timeout_sec * 1000,
      sendOpsAlert: sendOpsAlert(),
      logger,
      adminWebBaseUrl: "https://admin.example.test",
      clock: { nowMs: () => 0, sleep: async () => undefined },
    });

  /** 긴급 워커의 등록표(#103·#105·#107·#109). 재확인 판정은 `verdict`, 단계 전 회복 확인은 `watch`로 정합니다. */
  function registry(options: { verdict?: RecheckVerdict; watch?: RecoveryWatch } = {}) {
    const requester: RecheckRequester = {
      publish: async () => undefined,
      judge: async () => options.verdict ?? { result: "UNKNOWN", reason: "NO_VERIFIED_FRAME" },
      end: async () => undefined,
    };
    const { retryAcceptance, reportUnobserved, reportDispatch119, reportHelp119 } = createEmergencyCallAdapters({ emergencyCall: null, outbox: env.outbox, logger });
    return createEmergencyPhaseRegistry({
      config,
      logger,
      sendOpsAlert: sendOpsAlert(),
      requester,
      escalateTo119: async () => {
        throw new Error("이 시험에서는 119로 가지 않아야 합니다");
      },
      retryAcceptance,
      reportUnobserved,
      recoveryWatch: options.watch ?? createRecoveryWatch(redis),
      closeCheckWatch: { isUprightSince: async () => false },
      reportDispatch119,
      reportHelp119,
    });
  }
  const sweep = (reg: ReturnType<typeof registry>) =>
    sweepDueIncidents({ db: env.db, alert: config.alert, outbox: env.outbox, registry: reg, sendOpsAlert: sendOpsAlert(), logger });

  interface World {
    incidentId: string;
    first: string;
    second: string;
    guardian: string;
    deviceId: string;
  }

  /** 1·2차 담당자, 보호자(공유 알림 `isGuardianAlertEnabled`)가 있는 사건. 다음 동작과 마감은 `phase`·지금보다 1초 전입니다. */
  async function world(options: { status: IncidentStatus; step: 1 | 2 | null; phase?: "READ" | "ACTION" | "RECHECK" | "RECOVERY_RENOTICE" | null; isGuardianAlertEnabled?: boolean }): Promise<World> {
    const { agency, user: first } = await createUser(env.db);
    const { user: second } = await createUser(env.db);
    const { user: guardian } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    await env.db.update(recipients).set({ isGuardianAlertEnabled: options.isGuardianAlertEnabled ?? true }).where(eq(recipients.id, recipient.id));
    await env.db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient.id, userId: second.id, alertPriority: 2 },
    ]);
    await env.db.insert(guardians).values({ recipientId: recipient.id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
    const incident = await createIncident(env.db, recipient.id, options.status);
    const phase = options.phase === undefined ? "READ" : options.phase;
    await env.db
      .update(incidents)
      .set({
        currentStep: options.step,
        stepEnteredAt: new Date(Date.now() - 60_000),
        score: config.fall.high_score_threshold,
        recheckRequestId: phase === "RECHECK" ? randomUUID() : null,
        timerPhase: phase,
        timerDueAt: phase ? new Date(Date.now() - 1000) : null,
        ...(options.status === "RECOVERY_PENDING" ? { recoveredAt: new Date(), chainStoppedAt: new Date() } : {}),
      })
      .where(eq(incidents.id, incident.id));
    return { incidentId: incident.id, first: first.id, second: second.id, guardian: guardian.id, deviceId: randomUUID() };
  }

  function landmarks(): Landmarks {
    return POSE_LANDMARKS.map((_, i) => [0.5, 0.2 + (i / POSE_LANDMARKS.length) * 0.6, 0]) as Landmarks;
  }

  /** `secs`초 전부터 지금까지 0.2초마다 같은 자세의 좌표(재확인 아님)를 판정 자료에 넣습니다. */
  async function frames(w: World, posture: "LYING" | "SITTING", secs: number) {
    let seq = 0;
    for (let t = clockMs - secs * 1000; t <= clockMs; t += 200) {
      seq += 1;
      await recordFrameForJudgment(
        redis,
        { incidentId: w.incidentId, deviceId: w.deviceId, posture, lm: landmarks(), recheckRequestId: null, seq, receivedAtMs: t },
        { recoveryHoldSec: config.alert.recovery_hold_sec, frameGapSec: config.alert.unobserved_frame_gap_sec },
      );
    }
  }

  const incidentOf = async (id: string) => (await env.db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const recoveredNotices = (incidentId: string) =>
    env.db.select().from(notifications).where(and(eq(notifications.incidentId, incidentId), eq(notifications.type, "INCIDENT_RECOVERED")));
  const noticeUsers = async (incidentId: string) => (await recoveredNotices(incidentId)).map((n) => n.userId).sort();
  const secondStepAlerts = (incidentId: string) =>
    env.db.select().from(notifications).where(and(eq(notifications.incidentId, incidentId), eq(notifications.type, "INCIDENT_STEP"), eq(notifications.step, 2)));
  const callsOf = (incidentId: string) => env.db.select().from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId));
  const applier = () =>
    createRecoveryApplier({
      db: env.db,
      outbox: env.outbox,
      watch: createRecoveryWatch(redis),
      alert: config.alert,
      logger,
      notifyRecovered119: (incidentId) => emergency().notifyRecovered(env.outbox, { incidentId }),
    });

  describe("1·2단계에서 회복", () => {
    it("1차 단계에서 앉은 좌표가 5초 이어지면 2차 알림 없이 RECOVERY_PENDING이 되고, 통보는 1차와 보호자에게만 간다", async () => {
      const w = await world({ status: "NOTIFYING_1ST", step: 1 });
      await frames(w, "SITTING", config.alert.recovery_hold_sec + 1);

      // 확인 타이머 마감에 단계를 넘기기 전 회복을 다시 봅니다.
      const result = await sweep(registry());

      expect(result).toMatchObject({ advanced: 1, failed: 0 });
      const incident = await incidentOf(w.incidentId);
      expect(incident).toMatchObject({ status: "RECOVERY_PENDING", timerPhase: "RECOVERY_RENOTICE" });
      expect(incident.chainStoppedAt).not.toBeNull();
      expect(incident.timerDueAt!.getTime() - incident.recoveredAt!.getTime()).toBe(config.alert.recovery_renotice_min * 60 * 1000);
      expect(await secondStepAlerts(w.incidentId)).toHaveLength(0);
      expect(await noticeUsers(w.incidentId)).toEqual([w.first, w.guardian].sort());
      expect((await recoveredNotices(w.incidentId)).every((n) => n.channel === "GENERAL")).toBe(true);
    });

    it("좌표를 받는 쪽(API)에서도 바로 적용하고, 다시 와도 통보는 한 번이다", async () => {
      const w = await world({ status: "NOTIFYING_2ND", step: 2, phase: "ACTION" });
      await frames(w, "SITTING", config.alert.recovery_hold_sec + 1);
      const apply = applier();

      const first = await apply(await incidentOf(w.incidentId));
      const again = await apply(await incidentOf(w.incidentId));

      expect(first).toMatchObject({ kind: "RECOVERED", isAfter119: false });
      expect(again).toBeNull();
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "RECOVERY_PENDING" });
      expect(await noticeUsers(w.incidentId)).toEqual([w.first, w.second, w.guardian].sort());
    });

    it("보호자 공유 알림을 끈 대상자는 보호자에게 통보하지 않는다", async () => {
      const w = await world({ status: "NOTIFYING_1ST", step: 1, isGuardianAlertEnabled: false });
      await frames(w, "SITTING", config.alert.recovery_hold_sec + 1);
      await applier()(await incidentOf(w.incidentId));
      expect(await noticeUsers(w.incidentId)).toEqual([w.first]);
    });

    it("앉은 지 5초가 안 됐거나 누운 채면 회복이 아니고 원래대로 2차로 넘어간다", async () => {
      const w = await world({ status: "NOTIFYING_1ST", step: 1 });
      await frames(w, "SITTING", config.alert.recovery_hold_sec - 2);
      expect(await applier()(await incidentOf(w.incidentId))).toBeNull();

      const lying = await world({ status: "NOTIFYING_1ST", step: 1 });
      await frames(lying, "LYING", config.alert.recovery_hold_sec + 1);
      expect(await applier()(await incidentOf(lying.incidentId))).toBeNull();

      await sweep(registry());
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2 });
      expect(await incidentOf(lying.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2 });
      expect(await recoveredNotices(w.incidentId)).toHaveLength(0);
    });

    it("재확인이 회복이면 119 없이 회복 확인 대기가 되고 1·2차와 보호자에게 통보가 간다", async () => {
      const w = await world({ status: "NOTIFYING_2ND", step: 2, phase: "RECHECK" });

      await sweep(registry({ verdict: { result: "RECOVERED", reason: "RECOVERED" } }));

      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "RECOVERY_PENDING", recheckResult: "RECOVERED", timerPhase: "RECOVERY_RENOTICE" });
      expect(await callsOf(w.incidentId)).toHaveLength(0);
      expect(await noticeUsers(w.incidentId)).toEqual([w.first, w.second, w.guardian].sort());
    });
  });

  describe("회복 확인 대기의 재통보", () => {
    it("1단계에서 회복한 사건의 마감이 지나면 재통보 1번과 2차 일반 알림이 가고, 그 뒤로는 가지 않으며 119는 없다", async () => {
      const w = await world({ status: "NOTIFYING_1ST", step: 1 });
      await frames(w, "SITTING", config.alert.recovery_hold_sec + 1);
      await applier()(await incidentOf(w.incidentId));
      expect(await noticeUsers(w.incidentId)).toEqual([w.first, w.guardian].sort());
      await env.db.update(incidents).set({ timerDueAt: new Date(Date.now() - 1000) }).where(eq(incidents.id, w.incidentId));

      const first = await sweep(registry());
      const second = await sweep(registry());

      expect(first.advanced).toBe(1);
      expect(second.due).toBe(0);
      const incident = await incidentOf(w.incidentId);
      expect(incident).toMatchObject({ status: "RECOVERY_PENDING", timerPhase: null, timerDueAt: null });
      // 처음 통보(1차·보호자) + 재통보(1차·보호자) + 2차 일반 알림
      expect(await noticeUsers(w.incidentId)).toEqual([w.first, w.first, w.guardian, w.guardian, w.second].sort());
      expect(await callsOf(w.incidentId)).toHaveLength(0);
      const renotice = (await env.db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, w.incidentId))).filter((e) => e.kind === "RECOVERED");
      expect(renotice).toHaveLength(2);
    });

    it("본인 '괜찮아요'(SELF_CONFIRM)로 닫히면 남은 재통보는 가지 않는다", async () => {
      const w = await world({ status: "RECOVERY_PENDING", step: 2, phase: "RECOVERY_RENOTICE" });

      const closed = await env.outbox.transaction((ctx) => closeRecoveryPending(ctx, { incidentId: w.incidentId, closeMethod: "SELF_CONFIRM" }));
      const again = await env.outbox.transaction((ctx) => closeRecoveryPending(ctx, { incidentId: w.incidentId, closeMethod: "SELF_CONFIRM" }));
      await sweep(registry());

      expect(closed).toMatchObject({ kind: "CLOSED", change: { status: "RESOLVED" } });
      expect(again).toEqual({ kind: "NO_CHANGE", reason: "NOT_RECOVERY_PENDING" });
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "RESOLVED", closeMethod: "SELF_CONFIRM", timerPhase: null });
      expect(await recoveredNotices(w.incidentId)).toHaveLength(0);
    });

    it("다른 곳이 먼저 닫았으면(조치·새 사건) 재통보 처리기는 아무것도 하지 않는다", async () => {
      const w = await world({ status: "RECOVERY_PENDING", step: 2, phase: "RECOVERY_RENOTICE" });
      // 대기 중 새 사건이 생겨 "새 사건으로 이어짐"으로 끝남(API #112). 다음 동작은 남아 있어도 상태가 바뀌어 처리기가 버립니다.
      await env.db.update(incidents).set({ status: "RESOLVED", closeMethod: "NEW_INCIDENT", closedAt: new Date() }).where(eq(incidents.id, w.incidentId));

      const result = await env.outbox.transaction((ctx) => runEscalationPhase(ctx, registry(), { incidentId: w.incidentId }));

      expect(result).toMatchObject({ kind: "NO_CHANGE", reason: "NOT_RECOVERY_PENDING" });
      expect(await recoveredNotices(w.incidentId)).toHaveLength(0);
    });
  });

  describe("119 뒤 회복", () => {
    it("상태는 ESCALATED_119로 남고, 같은 사건 번호로 정상 회복 메시지가 한 번 가며 1·2차·보호자에게 통보가 간다", async () => {
      const w = await world({ status: "ESCALATED_119", step: 2, phase: null });
      const { displayNo } = await incidentOf(w.incidentId);
      await env.db.insert(emergencyCalls).values({ incidentId: w.incidentId, trigger: "NO_RESPONSE", payloadEnc: "test-only", acceptedAt: new Date(), acceptNo: "m-1" });
      await frames(w, "SITTING", config.alert.recovery_hold_sec + 1);
      const apply = applier();

      const result = await apply(await incidentOf(w.incidentId));
      await apply(await incidentOf(w.incidentId));

      expect(result).toMatchObject({ kind: "RECOVERED", isAfter119: true });
      const incident = await incidentOf(w.incidentId);
      expect(incident.status).toBe("ESCALATED_119");
      expect(incident.recoveredAt).not.toBeNull();
      expect(mock119.sent).toHaveLength(1);
      expect(mock119.sent[0]).toContain("정상 회복");
      expect(mock119.sent[0]).toContain(displayNo);
      const [call] = await callsOf(w.incidentId);
      expect(call!.recoveryNotifiedAt).not.toBeNull();
      expect(await noticeUsers(w.incidentId)).toEqual([w.first, w.second, w.guardian].sort());
    });

    it("정상 회복 메시지를 보내지 못하면 운영 알림을 한 번 보내고 접수 기록에 알린 시각을 남기지 않는다", async () => {
      const w = await world({ status: "ESCALATED_119", step: 2, phase: null });
      await env.db.insert(emergencyCalls).values({ incidentId: w.incidentId, trigger: "NO_RESPONSE", payloadEnc: "test-only" });
      await env.db.update(incidents).set({ recoveredAt: new Date() }).where(eq(incidents.id, w.incidentId));
      mock119.setSteps([], { status: 503 });

      const result = await emergency().notifyRecovered(env.outbox, { incidentId: w.incidentId });

      expect(result).toMatchObject({ kind: "FAILED", attempts: config.alert.send_retry_count });
      const [call] = await callsOf(w.incidentId);
      expect(call!.recoveryNotifiedAt).toBeNull();
      expect(opsTransport.sent.filter((t) => t.includes("MOCK_119_CALL_FAILED") && t.includes("RECOVERY_NOTICE_FAILED"))).toHaveLength(1);
    });
  });
});
