import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuditLog } from "../audit/log.js";
import { createFieldCipher } from "../crypto/field-cipher.js";
import { createAuditStore } from "../db/audit-store.js";
import * as schema from "../db/schema/index.js";
import { createEmergencyCall, emergencyCallPolicyFromConfig, type EmergencyCallRequest, type EmergencyCallResult } from "../emergency-call/report.js";
import { FakeMock119Transport } from "../emergency-call/webhook.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { renderIncidentNotification } from "../incident/notification-templates.js";
import { createLogger } from "../logger.js";
import { createPgDedupe } from "../ops-alert/dedupe.js";
import { createOpsAlerter } from "../ops-alert/send.js";
import { FakeOpsAlertTransport } from "../ops-alert/transport.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createIncident, createRecipient, createUser } from "../queue/test-fixtures.js";
import { createMemoryRedisHub } from "../realtime/redis.js";
import { recordFrameForJudgment } from "../realtime/skeleton-store.js";
import { createCallCapGate } from "./call-gate.js";
import { chooseSweepTrigger, createDlqSweepEscalation } from "./dlq-sweep.js";
import { createEmergencyCallAdapters, createEmergencyPhaseRegistry } from "./emergency-registry.js";
import type { RecheckRequester, RecheckVerdict } from "./recheck.js";
import { sweepDueIncidents } from "./sweep.js";
import { runUnobservedCheck } from "./unobserved.js";

// 이슈 #107 할 일 5·6: DLQ 처리기에서 도는 주기 점검. 긴급 워커가 모두 멈춘 상황을 "큐 메시지 없이 DLQ 처리기의 점검만 돈다"로 만듭니다.
// 재확인 판정은 가짜 요청기(판정만 돌려줌)로 정하고, 119 접수는 실제 공통 함수(모의 웹훅)와 게이트를 붙여 접수 기록의 사유를 봅니다.

const { emergencyCalls, incidents, notifications, recipientAssignments, recipients } = schema;
// 다른 시험의 접수 기록이 시스템 전체 상한에 걸리지 않게 넉넉히 둡니다.
const ALERT = { ...config.alert, system_call_max_count: 1000 };

describe.skipIf(!TEST_DB_URL)("DLQ 처리기의 주기 점검 (#107 할 일 5·6)", () => {
  let env: QueueTestEnv;
  let transport: FakeOpsAlertTransport;
  const logger = createLogger({ service: "test", write: () => undefined });
  // 주소는 API가 암호화하고 DLQ 처리기는 복호화만 합니다. 같은 키로 두 쪽을 만듭니다.
  const key = randomBytes(32);
  const cipher = createFieldCipher({ kind: "local", service: "dlq-handler", key });
  const apiCipher = createFieldCipher({ kind: "local", service: "api", key });

  beforeAll(async () => {
    env = await setupQueueTestEnv();
    transport = new FakeOpsAlertTransport(logger);
  });
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    transport.sent.length = 0;
    await env.tmp.pool.query("UPDATE incidents SET timer_phase = NULL, timer_due_at = NULL");
  });

  const sendOpsAlert = () =>
    createOpsAlerter({ transport, dedupe: createPgDedupe(env.tmp.pool), logger, policy: { attempts: 1, delaysSec: [], timeoutSec: 1 } });

  /** 판정만 돌려주는 재확인 요청기. 실제 요청기는 Redis의 좌표로 판정합니다. */
  const requesterOf = (verdict: RecheckVerdict): RecheckRequester => ({
    publish: async () => undefined,
    judge: async () => verdict,
    end: async () => undefined,
  });

  /** DLQ 처리기 main.ts와 같은 조립. 119 접수는 실제 공통 함수(모의 웹훅)입니다. */
  function dlqHandler(verdict: RecheckVerdict = { result: "DANGER_PERSISTS", reason: "NOT_UPRIGHT" }) {
    const alerter = sendOpsAlert();
    const mock119 = new FakeMock119Transport(logger);
    const emergencyCall = createEmergencyCall({
      policy: emergencyCallPolicyFromConfig(config),
      transport: mock119,
      cipher,
      audit: createAuditLog({ store: createAuditStore(env.db) }),
      auditTimeoutMs: config.audit.fallback_save_timeout_sec * 1000,
      sendOpsAlert: alerter,
      logger,
      adminWebBaseUrl: "https://admin.example.test",
      gate: createCallCapGate({ alert: ALERT, logger, sendOpsAlert: alerter }),
      clock: { nowMs: () => 0, sleep: async () => undefined },
    });
    const { retryAcceptance, reportUnobserved, reportDispatch119, reportHelp119 } = createEmergencyCallAdapters({ emergencyCall, outbox: env.outbox, logger });
    const registry = createEmergencyPhaseRegistry({
      config: { ...config, alert: ALERT },
      logger,
      sendOpsAlert: alerter,
      requester: requesterOf(verdict),
      escalateTo119: createDlqSweepEscalation({ db: env.db, outbox: env.outbox, report119: emergencyCall.report.bind(emergencyCall), sendOpsAlert: alerter, logger }),
      retryAcceptance,
      reportUnobserved,
      // 좌표 판정 자료는 쓰지 않습니다(회복은 재확인 판정으로만 봄).
      recoveryWatch: { isRecovered: async () => false },
      closeCheckWatch: { isUprightSince: async () => false },
      reportDispatch119,
      reportHelp119,
    });
    return {
      mock119,
      sweep: () => sweepDueIncidents({ db: env.db, alert: ALERT, outbox: env.outbox, registry, sendOpsAlert: alerter, logger, retryAcceptance }),
    };
  }

  /**
   * 2단계 재확인 마감이 지난 사건(높은 점수 낙상). 1·2차 담당자에게 단계 알림이 하나씩 있고 상태는 `QUEUED`입니다(긴급 워커가 보내지 못함).
   * `sentStep`을 주면 그 단계 알림을 `SENT`로 둡니다.
   */
  async function recheckDueWorld(options: { sentStep?: 1 | 2; failedStep?: 1 | 2 } = {}) {
    const { agency, user: first } = await createUser(env.db);
    const { user: second } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    await env.db.update(recipients).set({ addressDetailEnc: await apiCipher.encrypt("address", "시험 주소") }).where(eq(recipients.id, recipient.id));
    await env.db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient.id, userId: second.id, alertPriority: 2 },
    ]);
    const created = await createIncident(env.db, recipient.id, "NOTIFYING_2ND");
    const [incident] = await env.db
      .update(incidents)
      .set({
        score: config.fall.high_score_threshold,
        currentStep: 2,
        stepEnteredAt: new Date(Date.now() - 60_000),
        recheckRequestId: randomUUID(),
        recheckStartedAt: new Date(Date.now() - 20_000),
        timerPhase: "RECHECK",
        timerDueAt: new Date(Date.now() - 1000),
      })
      .where(eq(incidents.id, created.id))
      .returning();
    const ids: Record<1 | 2, string> = { 1: "", 2: "" };
    for (const step of [1, 2] as const) {
      const { notificationId } = await env.outbox.transaction((ctx) =>
        requestIncidentNotification(ctx, {
          incidentId: incident!.id,
          userId: step === 1 ? first.id : second.id,
          type: "INCIDENT_STEP",
          step,
          target: "ASSIGNEE",
          ...renderIncidentNotification("STEP_FALL", { recipientName: "테스트 대상자", cameraLabel: "안방", at: incident!.detectedAt }),
          traceId: incident!.traceId,
        }),
      );
      ids[step] = notificationId;
    }
    if (options.sentStep) {
      await env.db.update(notifications).set({ status: "SENT" }).where(eq(notifications.id, ids[options.sentStep]));
    }
    if (options.failedStep) {
      await env.db.update(notifications).set({ status: "FAILED" }).where(eq(notifications.id, ids[options.failedStep]));
    }
    return incident!;
  }

  const callsOf = (incidentId: string) => env.db.select().from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId));
  const incidentOf = async (id: string) => (await env.db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const sendFailureAlerts = (incidentId: string) => transport.sent.filter((text) => text.includes("EMERGENCY_CALL_BY_SEND_FAILURE") && text.includes(incidentId));

  describe("접수 사유 고르기 (할 일 6)", () => {
    it("1·2차 단계 알림이 모두 QUEUED면 PUSH_FAILED", async () => {
      const incident = await recheckDueWorld();
      expect(await chooseSweepTrigger(env.db, incident.id)).toBe("PUSH_FAILED");
    });

    it("하나라도 SENT 이후면 NO_RESPONSE", async () => {
      const incident = await recheckDueWorld({ sentStep: 1 });
      expect(await chooseSweepTrigger(env.db, incident.id)).toBe("NO_RESPONSE");
    });

    it("발송 실패(FAILED)는 발송되지 않은 것으로 센다", async () => {
      const incident = await recheckDueWorld({ failedStep: 2 });
      expect(await chooseSweepTrigger(env.db, incident.id)).toBe("PUSH_FAILED");
    });

    it("보호자 알림·단계 없는 알림이 발송돼도 단계 알림만 본다", async () => {
      const incident = await recheckDueWorld();
      const [assignee] = await env.db.select({ userId: notifications.userId }).from(notifications).where(eq(notifications.incidentId, incident.id)).limit(1);
      await env.outbox.transaction((ctx) =>
        requestIncidentNotification(ctx, {
          incidentId: incident.id,
          userId: assignee!.userId!,
          type: "INCIDENT_GUARDIAN",
          step: null,
          target: "GUARDIAN",
          ...renderIncidentNotification("STEP_FALL", { recipientName: "테스트 대상자", cameraLabel: "안방", at: incident.detectedAt }),
          traceId: incident.traceId,
        }),
      );
      await env.db
        .update(notifications)
        .set({ status: "SENT" })
        .where(and(eq(notifications.incidentId, incident.id), eq(notifications.type, "INCIDENT_GUARDIAN")));
      expect(await chooseSweepTrigger(env.db, incident.id)).toBe("PUSH_FAILED");
    });
  });

  describe("긴급 워커가 모두 멈춤 (시험 시나리오 26)", () => {
    it("DLQ 처리기의 점검만으로 119(모의)가 나가고, 사유는 PUSH_FAILED, 운영 알림은 1번이다", async () => {
      const incident = await recheckDueWorld();
      const handler = dlqHandler();

      const result = await handler.sweep();

      expect(result).toMatchObject({ advanced: 1, failed: 0 });
      expect(await incidentOf(incident.id)).toMatchObject({ status: "ESCALATED_119", recheckResult: "DANGER_PERSISTS" });
      const calls = await callsOf(incident.id);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.trigger).toBe("PUSH_FAILED");
      expect(handler.mock119.sent).toHaveLength(1);
      expect(sendFailureAlerts(incident.id)).toHaveLength(1);

      // 다음 점검이 와도 접수·알림은 늘지 않습니다.
      await handler.sweep();
      expect(await callsOf(incident.id)).toHaveLength(1);
      expect(sendFailureAlerts(incident.id)).toHaveLength(1);
    });

    it("DLQ 처리기 2대가 같은 사건을 동시에 점검해도 접수 1건, 운영 알림 1번이다", async () => {
      const incident = await recheckDueWorld();
      const a = dlqHandler();
      const b = dlqHandler();

      const [ra, rb] = await Promise.all([a.sweep(), b.sweep()]);

      expect(ra.advanced + rb.advanced).toBe(1);
      expect(await callsOf(incident.id)).toHaveLength(1);
      expect(a.mock119.sent.length + b.mock119.sent.length).toBe(1);
      expect(sendFailureAlerts(incident.id)).toHaveLength(1);
    });

    it("단계 알림이 하나라도 발송된 사건은 사유 NO_RESPONSE이고 발송 실패 운영 알림은 없다", async () => {
      const incident = await recheckDueWorld({ sentStep: 2 });
      const handler = dlqHandler();

      await handler.sweep();

      const calls = await callsOf(incident.id);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.trigger).toBe("NO_RESPONSE");
      expect(sendFailureAlerts(incident.id)).toHaveLength(0);
    });

    it("재확인이 회복이면 119 없이 회복 확인 대기로 두고 운영 알림도 없다", async () => {
      const incident = await recheckDueWorld();
      const handler = dlqHandler({ result: "RECOVERED", reason: "RECOVERED" });

      await handler.sweep();

      expect(await incidentOf(incident.id)).toMatchObject({ status: "RECOVERY_PENDING" });
      expect(await callsOf(incident.id)).toHaveLength(0);
      expect(sendFailureAlerts(incident.id)).toHaveLength(0);
    });
  });

  // 이슈 #1152: 긴급 워커가 모두 멈추고 감지 폰의 좌표도 없으면 재확인이 "판정 불가"로 되풀이됩니다. DLQ 처리기의 "상태를 볼 수 없음" 감시가 끊습니다.
  describe("긴급 워커가 모두 멈추고 좌표도 없음 (F-ESC-09, F-ESC-10, #1152)", () => {
    const NO_FRAME: RecheckVerdict = { result: "UNKNOWN", reason: "NO_VERIFIED_FRAME" };

    /** 좌표를 한 번도 받지 못한 채 재확인 마감이 지난 낙상 사건. */
    async function noFrameWorld() {
      const incident = await recheckDueWorld();
      await env.db
        .update(incidents)
        .set({ receivedAt: new Date(Date.now() - (ALERT.unobserved_confirm_sec + 30) * 1000) })
        .where(eq(incidents.id, incident.id));
      return incident;
    }

    const redis = createMemoryRedisHub().client();
    const detect = () => runUnobservedCheck({ db: env.db, outbox: env.outbox, redis, alert: ALERT, logger, isWithinGrace: () => false });
    const expire = (id: string) => env.db.update(incidents).set({ timerDueAt: new Date(Date.now() - 1000) }).where(eq(incidents.id, id));
    const unobservedNotes = (id: string) =>
      env.db.select().from(notifications).where(and(eq(notifications.incidentId, id), eq(notifications.type, "INCIDENT_UNOBSERVED")));

    it("주기 점검만으로는 재확인을 되풀이할 뿐 119로 가지 않는다", async () => {
      const incident = await noFrameWorld();
      const handler = dlqHandler(NO_FRAME);

      for (let i = 0; i < 3; i += 1) {
        await handler.sweep();
        await expire(incident.id);
      }

      expect(await incidentOf(incident.id)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "RECHECK" });
      expect(await callsOf(incident.id)).toHaveLength(0);
    });

    it("감시가 함께 돌면 UNOBSERVED를 거쳐 119(모의) 접수 1건이 되고, 동시에 여러 곳이 돌아도 알림과 접수는 한 번씩이다", async () => {
      const incident = await noFrameWorld();
      const a = dlqHandler(NO_FRAME);
      const b = dlqHandler(NO_FRAME);

      const entered = await Promise.all([detect(), detect(), detect(), detect()]);

      expect(entered.reduce((sum, r) => sum + r.entered, 0)).toBe(1);
      expect(await incidentOf(incident.id)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "UNOBSERVED" });
      expect(await unobservedNotes(incident.id)).toHaveLength(2);

      await expire(incident.id);
      await Promise.all([a.sweep(), b.sweep()]);

      expect(await incidentOf(incident.id)).toMatchObject({ status: "ESCALATED_119" });
      const calls = await callsOf(incident.id);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.trigger).toBe("UNOBSERVED");
      expect(a.mock119.sent.length + b.mock119.sent.length).toBe(1);
    });

    it("좌표가 다시 들어오면 2차 조치 대기로 돌아간다", async () => {
      const incident = await noFrameWorld();
      await detect();
      const now = Date.now();
      const deviceId = randomUUID();
      for (let at = now - (ALERT.unobserved_release_sec + 1) * 1000; at <= now; at += 200) {
        await recordFrameForJudgment(
          redis,
          { incidentId: incident.id, deviceId, posture: "LYING", lm: null, recheckRequestId: null, seq: 0, receivedAtMs: at },
          { recoveryHoldSec: ALERT.recovery_hold_sec, frameGapSec: ALERT.unobserved_frame_gap_sec },
        );
      }

      expect((await detect()).released).toBe(1);
      expect(await incidentOf(incident.id)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "ACTION" });
      expect(await callsOf(incident.id)).toHaveLength(0);
    });

    it("모의 낙상 사건은 감시에서 빠진다", async () => {
      const incident = await noFrameWorld();
      const [assignee] = await env.db.select({ userId: notifications.userId }).from(notifications).where(eq(notifications.incidentId, incident.id)).limit(1);
      await env.db.update(incidents).set({ mockFallScenario: "LYING", mockFallRequestedBy: assignee!.userId }).where(eq(incidents.id, incident.id));

      await detect();

      expect(await incidentOf(incident.id)).toMatchObject({ timerPhase: "RECHECK" });
    });
  });

  describe("119 접수 함수가 꺼져 있을 때", () => {
    it("접수하지 않고 운영 알림도 보내지 않는다(사건은 마감 시각과 다음 점검에 맡김)", async () => {
      const incident = await recheckDueWorld();
      const escalate = createDlqSweepEscalation({ db: env.db, outbox: env.outbox, report119: null, sendOpsAlert: sendOpsAlert(), logger });

      await escalate({ id: incident.id, traceId: incident.traceId }, "NO_RESPONSE");

      expect(await callsOf(incident.id)).toHaveLength(0);
      expect(sendFailureAlerts(incident.id)).toHaveLength(0);
    });

    it("보류(HELD)·이미 처리됨이면 발송 실패 운영 알림을 보내지 않는다", async () => {
      const incident = await recheckDueWorld();
      for (const reason of ["HELD", "ALREADY_REPORTED"] as const) {
        const escalate = createDlqSweepEscalation({
          db: env.db,
          outbox: env.outbox,
          report119: async (): Promise<EmergencyCallResult> => ({ kind: "NO_CHANGE", reason }),
          sendOpsAlert: sendOpsAlert(),
          logger,
        });
        await escalate({ id: incident.id, traceId: incident.traceId }, "NO_RESPONSE");
      }
      expect(sendFailureAlerts(incident.id)).toHaveLength(0);
    });
  });

  describe("재확인 처리기가 처음부터 발송 실패로 넘길 때(부록 B 307·316번)", () => {
    it("알림 발송 여부를 다시 보지 않고 PUSH_FAILED로 접수하며, 긴급 워커와 같이 운영 알림은 보내지 않는다", async () => {
      const incident = await recheckDueWorld();
      // 1·2차 알림이 발송된 사건이어도 처리기가 준 사유를 그대로 씁니다.
      await env.db.update(notifications).set({ status: "SENT" }).where(eq(notifications.incidentId, incident.id));
      const requests: EmergencyCallRequest[] = [];
      const escalate = createDlqSweepEscalation({
        db: env.db,
        outbox: env.outbox,
        report119: async (_outbox, request): Promise<EmergencyCallResult> => {
          requests.push(request);
          return { kind: "ACCEPTED", incidentId: incident.id, acceptNo: null, attempts: 1 };
        },
        sendOpsAlert: sendOpsAlert(),
        logger,
      });

      await escalate({ id: incident.id, traceId: incident.traceId }, "PUSH_FAILED");

      expect(requests).toEqual([{ incidentId: incident.id, trigger: "PUSH_FAILED" }]);
      expect(sendFailureAlerts(incident.id)).toHaveLength(0);
    });
  });
});
