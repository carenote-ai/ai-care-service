import { randomUUID } from "node:crypto";
import type { QueueMessage } from "@ai-care/contracts";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuditLog } from "../audit/log.js";
import { createFieldCipher } from "../crypto/field-cipher.js";
import { createAuditStore } from "../db/audit-store.js";
import * as schema from "../db/schema/index.js";
import { createEmergencyCall, emergencyCallPolicyFromConfig } from "../emergency-call/report.js";
import { FakeMock119Transport } from "../emergency-call/webhook.js";
import { createLogger } from "../logger.js";
import type { OpsAlertInput, OpsAlertResult } from "../ops-alert/index.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createIncident, createRecipient, createUser } from "../queue/test-fixtures.js";
import { createEmergencyCallAdapters, createEmergencyPhaseRegistry } from "./emergency-registry.js";
import { cancelHelpRequest, createHelpRequest, replySelfCheck, requestSelfChecks, type CreateHelpRequestResult, type ReportHelp119 } from "./help-request.js";
import type { RecheckRequester } from "./recheck.js";
import { sweepDueIncidents } from "./sweep.js";

// 이슈 #170: 도움 요청(F-DET-05)과 본인 확인(F-INC-12)의 공통 함수를 실제 PostgreSQL로 확인합니다.
// 대상자 폰 토큰(#169)은 아직 없어 대상자 폰 ID는 시험이 만든 UUID입니다. 119는 가짜 웹훅이거나 부른 것만 기록합니다.

const { auditLogs, emergencyCalls, guardians, incidentEvents, incidents, notifications, outboxMessages, recipientAssignments } = schema;

describe.skipIf(!TEST_DB_URL)("도움 요청과 본인 확인 (#170)", () => {
  let env: QueueTestEnv;
  let opsAlerts: OpsAlertInput[];
  let reported: { id: string; expectedPhase?: string }[];
  let mock119: FakeMock119Transport;
  const logger = createLogger({ service: "test", write: () => undefined });
  const cipher = createFieldCipher({ kind: "local", service: "worker", key: new Uint8Array(32).fill(3) });

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    opsAlerts = [];
    reported = [];
    mock119 = new FakeMock119Transport(logger);
    await env.tmp.pool.query("UPDATE incidents SET timer_phase = NULL, timer_due_at = NULL");
  });

  const sendOpsAlert = async (input: OpsAlertInput): Promise<OpsAlertResult> => {
    opsAlerts.push(input);
    return { status: "SENT", attempts: 1 };
  };
  const fakeReport: ReportHelp119 = async (incident, options) => {
    reported.push({ id: incident.id, ...(options?.expectedPhase ? { expectedPhase: options.expectedPhase } : {}) });
  };
  const deps = { config, logger, sendOpsAlert, reportHelp119: fakeReport };

  /** 실제 119 접수 공통 함수(가짜 웹훅)를 붙인 긴급 워커 등록표. */
  function registryWith119(override: { reportHelp119?: ReportHelp119 } = {}) {
    const emergencyCall = createEmergencyCall({
      policy: emergencyCallPolicyFromConfig(config),
      transport: mock119,
      cipher,
      audit: createAuditLog({ store: createAuditStore(env.db) }),
      auditTimeoutMs: config.audit.fallback_save_timeout_sec * 1000,
      sendOpsAlert,
      logger,
      adminWebBaseUrl: "https://admin.example.test",
      clock: { nowMs: () => 0, sleep: async () => undefined },
    });
    const adapters = createEmergencyCallAdapters({ emergencyCall, outbox: env.outbox, logger });
    const requester: RecheckRequester = { publish: async () => undefined, judge: async () => ({ result: "UNKNOWN", reason: "NO_VERIFIED_FRAME" }), end: async () => undefined };
    return createEmergencyPhaseRegistry({
      config,
      logger,
      sendOpsAlert,
      requester,
      escalateTo119: async () => undefined,
      ...adapters,
      ...override,
      recoveryWatch: { isRecovered: async () => false },
      closeCheckWatch: { isUprightSince: async () => false },
    });
  }
  const sweep = (registry: ReturnType<typeof registryWith119>) =>
    sweepDueIncidents({ db: env.db, alert: config.alert, outbox: env.outbox, registry, sendOpsAlert, logger });

  interface World {
    recipientId: string;
    first: string;
    second: string;
    guardian: string;
    phoneId: string;
  }

  async function world(): Promise<World> {
    const { agency, user: first } = await createUser(env.db);
    const { user: second } = await createUser(env.db);
    const { user: guardian } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    await env.db.update(schema.recipients).set({ isGuardianAlertEnabled: true }).where(eq(schema.recipients.id, recipient.id));
    await env.db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient.id, userId: second.id, alertPriority: 2 },
    ]);
    await env.db.insert(guardians).values({ recipientId: recipient.id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
    // 알림 행의 `recipient_device_id`는 `recipient_devices`를 가리키는 외래 키라(#169) 실제 행을 만듭니다.
    const [phone] = await env.db.insert(schema.recipientDevices).values({ recipientId: recipient.id, tokenId: randomUUID(), appVersion: "1.0.0" }).returning();
    return { recipientId: recipient.id, first: first.id, second: second.id, guardian: guardian.id, phoneId: phone!.id };
  }

  const request = (w: World, clientRequestId = randomUUID()): Promise<CreateHelpRequestResult> =>
    env.outbox.transaction((ctx) => createHelpRequest(ctx, deps, { recipientId: w.recipientId, recipientDeviceId: w.phoneId, clientRequestId, traceId: randomUUID() }));
  const cancel = (w: World, incidentId: string) => env.outbox.transaction((ctx) => cancelHelpRequest(ctx, { config, logger }, { incidentId, recipientId: w.recipientId }));
  const incidentOf = async (id: string) => (await env.db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const notificationsOf = (incidentId: string) => env.db.select().from(notifications).where(eq(notifications.incidentId, incidentId));
  const closedMessagesOf = async (incidentId: string) =>
    (await env.db.select().from(outboxMessages)).filter((m) => m.messageType === "INCIDENT_CLOSED" && (m.envelope as QueueMessage).incidentId === incidentId);
  const makeDue = (incidentId: string) => env.db.update(incidents).set({ timerDueAt: new Date(Date.now() - 1000) }).where(eq(incidents.id, incidentId));
  const idOf = (result: CreateHelpRequestResult): string => {
    if (result.kind === "LIMITED") {
      throw new Error("사건이 없음");
    }
    return result.incidentId;
  };

  describe("도움 요청 (F-DET-05)", () => {
    it("HELP_REQUEST 사건을 DIRECT_119·ESCALATED_119로 만들고 취소 유예 뒤로 119를 예약하며, 1차와 보호자에게만 알린다", async () => {
      const w = await world();
      const result = await request(w);
      expect(result.kind).toBe("CREATED");
      const incident = await incidentOf(idOf(result));
      expect([incident.type, incident.escalationMode, incident.status, incident.timerPhase, incident.score]).toEqual(["HELP_REQUEST", "DIRECT_119", "ESCALATED_119", "HELP_GRACE", null]);
      expect(incident.timerDueAt!.getTime() - incident.receivedAt.getTime()).toBe(config.help.cancel_grace_sec * 1000);
      const rows = await notificationsOf(incident.id);
      expect(rows.map((n) => [n.userId, n.type, n.step]).sort()).toEqual(
        [
          [w.first, "INCIDENT_STEP", null],
          [w.guardian, "INCIDENT_GUARDIAN", null],
        ].sort(),
      );
      const timers = (await env.db.select().from(outboxMessages)).filter(
        (m) => m.messageType === "ESCALATION_TIMER" && (m.envelope as QueueMessage).incidentId === incident.id,
      );
      expect(timers.map((t) => (t.envelope as Extract<QueueMessage, { type: "ESCALATION_TIMER" }>).payload.phase)).toEqual(["HELP_GRACE"]);
      expect(timers[0]!.delaySec).toBe(config.help.cancel_grace_sec);
    });

    it("취소 유예가 지나면 폰이 꺼져 있어도 주기 점검이 119(모의)를 접수하고 사유는 HELP_REQUEST다", async () => {
      const w = await world();
      const incidentId = idOf(await request(w));
      await makeDue(incidentId);
      await sweep(registryWith119());
      const calls = await env.db.select().from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId));
      expect(calls.map((c) => c.trigger)).toEqual(["HELP_REQUEST"]);
      expect(mock119.sent).toHaveLength(1);
      expect((await incidentOf(incidentId)).status).toBe("ESCALATED_119");
      // 다시 점검해도 접수는 한 건입니다.
      await makeDue(incidentId);
      await sweep(registryWith119());
      expect(await env.db.select().from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId))).toHaveLength(1);
    });

    it("유예 안에 취소하면 DISMISSED(SELF_CONFIRM)로 끝나고 119가 없다. 다시 취소하면 처음 결과", async () => {
      const w = await world();
      const incidentId = idOf(await request(w));
      const cancelled = await cancel(w, incidentId);
      expect(cancelled.kind).toBe("CANCELLED");
      const incident = await incidentOf(incidentId);
      expect([incident.status, incident.closeMethod, incident.timerPhase]).toEqual(["DISMISSED", "SELF_CONFIRM", null]);
      await env.db.update(incidents).set({ timerDueAt: new Date(Date.now() - 1000) }).where(eq(incidents.id, incidentId));
      await sweep(registryWith119());
      expect(await env.db.select().from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId))).toHaveLength(0);
      expect((await cancel(w, incidentId)).kind).toBe("ALREADY_CANCELLED");
      // 종료 후처리(#134)는 처음 취소할 때 한 번만 긴급 큐에 넣습니다.
      expect((await closedMessagesOf(incidentId)).map((m) => m.queue)).toEqual(["EMERGENCY"]);
    });

    it("유예가 지난 뒤에는 취소를 받지 않는다. 다른 대상자의 사건도 받지 않는다", async () => {
      const w = await world();
      const other = await world();
      const incidentId = idOf(await request(w));
      expect((await cancel(other, incidentId)).kind).toBe("NOT_FOUND");
      await makeDue(incidentId);
      expect((await cancel(w, incidentId)).kind).toBe("NOT_CANCELLABLE");
      expect((await incidentOf(incidentId)).status).toBe("ESCALATED_119");
      expect(await closedMessagesOf(incidentId)).toHaveLength(0);
    });

    it("유예가 지나 처리기가 돌았지만 119 접수 전에 멈췄어도 취소를 받지 않고, 다시 점검하면 119가 나간다", async () => {
      const w = await world();
      const clientRequestId = randomUUID();
      const incidentId = idOf(await request(w, clientRequestId));
      // 요청한 지 유예보다 1초 더 지난 상태. 처리기는 마감을 `call_retry_safety_sec` 뒤로 미루고, 접수 함수는 멈춘 것처럼 아무것도 하지 않습니다.
      const receivedAt = new Date(Date.now() - (config.help.cancel_grace_sec + 1) * 1000);
      await env.db.update(incidents).set({ receivedAt, timerDueAt: new Date(Date.now() - 1000) }).where(eq(incidents.id, incidentId));
      await sweep(registryWith119({ reportHelp119: async () => undefined }));
      const waiting = await incidentOf(incidentId);
      expect(waiting.timerPhase).toBe("HELP_GRACE");
      expect(waiting.timerDueAt!.getTime()).toBeGreaterThan(Date.now());
      expect((await cancel(w, incidentId)).kind).toBe("NOT_CANCELLABLE");
      // 같은 요청을 다시 보내도 미룬 마감이 아니라 처음 취소 마감을 돌려줍니다.
      const again = await request(w, clientRequestId);
      expect(again).toMatchObject({ kind: "REPLAY", cancelDeadlineAt: new Date(receivedAt.getTime() + config.help.cancel_grace_sec * 1000) });
      expect((await incidentOf(incidentId)).status).toBe("ESCALATED_119");
      await makeDue(incidentId);
      await sweep(registryWith119());
      expect((await env.db.select().from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId))).map((c) => c.trigger)).toEqual(["HELP_REQUEST"]);
    });

    it("같은 요청 ID로 다시 보내면 처음 사건을 돌려준다", async () => {
      const w = await world();
      const clientRequestId = randomUUID();
      const first = await request(w, clientRequestId);
      const again = await request(w, clientRequestId);
      expect(again).toMatchObject({ kind: "REPLAY", incidentId: idOf(first), isMerged: false });
      expect(await env.db.select().from(incidents).where(eq(incidents.recipientId, w.recipientId))).toHaveLength(1);
    });

    it(`1시간에 ${config.help.request_max_per_hour + 1}번째 요청은 사건을 만들지 않고 보안 이벤트와 1차·운영 알림을 남긴다`, async () => {
      const w = await world();
      for (let i = 0; i < config.help.request_max_per_hour; i += 1) {
        const id = idOf(await request(w));
        expect((await cancel(w, id)).kind).toBe("CANCELLED");
      }
      const limited = await request(w);
      expect(limited.kind).toBe("LIMITED");
      if (limited.kind === "LIMITED") {
        await limited.afterCommit();
      }
      expect(await env.db.select().from(incidents).where(eq(incidents.recipientId, w.recipientId))).toHaveLength(config.help.request_max_per_hour);
      const audits = await env.db.select().from(auditLogs).where(and(eq(auditLogs.targetId, w.recipientId), eq(auditLogs.action, "HELP_REQUEST_LIMITED")));
      expect(audits).toHaveLength(1);
      expect((audits[0]!.detail as Record<string, unknown>).securityEvent).toBe(true);
      const general = await env.db.select().from(notifications).where(and(eq(notifications.recipientId, w.recipientId), eq(notifications.type, "HELP_REQUEST_LIMITED")));
      expect(general.map((n) => [n.userId, n.channel])).toEqual([[w.first, "GENERAL"]]);
      expect(opsAlerts.map((a) => [a.kind, a.subjectId])).toEqual([["HELP_REQUEST_LIMITED", w.recipientId]]);
    });

    it("진행 중인 낙상 사건이 있으면 새 사건 없이 '도움 요청'을 기록하고 바로 119로 넘긴다", async () => {
      const w = await world();
      const fall = await createIncident(env.db, w.recipientId, "NOTIFYING_1ST");
      await env.db.update(incidents).set({ currentStep: 1, timerPhase: "READ", timerDueAt: new Date(Date.now() + 60_000) }).where(eq(incidents.id, fall.id));
      const result = await request(w);
      expect(result).toMatchObject({ kind: "MERGED", incidentId: fall.id, status: "ESCALATED_119" });
      if (result.kind === "MERGED") {
        await result.afterCommit?.();
      }
      expect(reported).toEqual([{ id: fall.id, expectedPhase: "HELP_GRACE" }]);
      const incident = await incidentOf(fall.id);
      expect([incident.status, incident.timerPhase]).toEqual(["ESCALATED_119", "HELP_GRACE"]);
      const events = await env.db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, fall.id), eq(incidentEvents.kind, "HELP_REQUESTED")));
      expect(events).toHaveLength(1);
      expect(await env.db.select().from(incidents).where(eq(incidents.recipientId, w.recipientId))).toHaveLength(1);
    });

    it("합친 뒤 119 접수 전에 멈춰도 주기 점검이 HELP_GRACE로 접수한다", async () => {
      const w = await world();
      const fall = await createIncident(env.db, w.recipientId, "NOTIFYING_2ND");
      await env.db.update(incidents).set({ currentStep: 2 }).where(eq(incidents.id, fall.id));
      await request(w);
      await makeDue(fall.id);
      await sweep(registryWith119());
      expect((await env.db.select().from(emergencyCalls).where(eq(emergencyCalls.incidentId, fall.id))).map((c) => c.trigger)).toEqual(["HELP_REQUEST"]);
    });
  });

  describe("본인 확인 (F-INC-12)", () => {
    const reply = (w: World, incidentId: string, answer: "OK" | "HELP") =>
      env.outbox.transaction((ctx) =>
        replySelfCheck(ctx, { alert: config.alert, logger, reportHelp119: fakeReport }, { incidentId, recipientId: w.recipientId, recipientDeviceId: w.phoneId, reply: answer }),
      );

    it("대상자 폰마다 SELF_CHECK를 긴급 채널로 넣고 PUSH_SEND는 target GENERAL, step 없음이다", async () => {
      const w = await world();
      await env.db.insert(schema.pushTokens).values({ recipientDeviceId: w.phoneId, fcmToken: `test-only-${randomUUID()}`, platform: "android", isNotificationEnabled: true, isEmergencyChannelEnabled: true });
      const fall = await createIncident(env.db, w.recipientId, "NOTIFYING_1ST");
      const ids = await env.outbox.transaction((ctx) => requestSelfChecks(ctx, { incidentId: fall.id, traceId: fall.traceId, phoneIds: [w.phoneId], at: new Date() }));
      expect(ids).toHaveLength(1);
      const [row] = await env.db.select().from(notifications).where(eq(notifications.id, ids[0]!));
      expect([row!.type, row!.channel, row!.userId, row!.recipientDeviceId, row!.step]).toEqual(["SELF_CHECK", "EMERGENCY", null, w.phoneId, null]);
      const [push] = (await env.db.select().from(outboxMessages)).filter((m) => JSON.stringify(m.envelope).includes(ids[0]!));
      expect(push!.queue).toBe("EMERGENCY");
      expect((push!.envelope as Extract<QueueMessage, { type: "PUSH_SEND" }>).payload).toMatchObject({ step: null, target: "GENERAL" });
    });

    it("푸시 토큰을 올리지 않은 대상자 폰에는 알림 행만 남기고 PUSH_SEND를 넣지 않는다(DLQ·운영 알림 없음)", async () => {
      const w = await world();
      const fall = await createIncident(env.db, w.recipientId, "NOTIFYING_1ST");
      const ids = await env.outbox.transaction((ctx) => requestSelfChecks(ctx, { incidentId: fall.id, traceId: fall.traceId, phoneIds: [w.phoneId], at: new Date() }));
      expect(ids).toHaveLength(1);
      const [row] = await env.db.select().from(notifications).where(eq(notifications.id, ids[0]!));
      expect([row!.type, row!.status, row!.recipientDeviceId]).toEqual(["SELF_CHECK", "QUEUED", w.phoneId]);
      expect((await env.db.select().from(outboxMessages)).filter((m) => JSON.stringify(m.envelope).includes(ids[0]!))).toHaveLength(0);
    });

    it("'괜찮아요'는 오탐(SELF_CONFIRM)으로 끝내고 닫은 뒤 확인을 시작한다", async () => {
      const w = await world();
      const fall = await createIncident(env.db, w.recipientId, "NOTIFYING_1ST");
      await env.db.update(incidents).set({ currentStep: 1 }).where(eq(incidents.id, fall.id));
      const result = await reply(w, fall.id, "OK");
      expect(result).toMatchObject({ kind: "ACCEPTED", status: "DISMISSED" });
      const incident = await incidentOf(fall.id);
      expect([incident.status, incident.closeMethod, incident.closedBy, incident.timerPhase]).toEqual(["DISMISSED", "SELF_CONFIRM", null, "CLOSE_CHECK"]);
      expect(reported).toEqual([]);
      expect((await reply(w, fall.id, "OK")).kind).toBe("REPLAY");
      expect((await reply(w, fall.id, "HELP")).kind).toBe("NOT_PENDING");
      // 종료 후처리(#134)는 답을 다시 보내도 한 번만 긴급 큐에 넣습니다.
      expect((await closedMessagesOf(fall.id)).map((m) => m.queue)).toEqual(["EMERGENCY"]);
    });

    it("'도와주세요'는 재확인 없이 바로 119로 넘긴다", async () => {
      const w = await world();
      const fall = await createIncident(env.db, w.recipientId, "NOTIFYING_1ST");
      const result = await reply(w, fall.id, "HELP");
      expect(result).toMatchObject({ kind: "ACCEPTED", status: "ESCALATED_119" });
      if (result.kind === "ACCEPTED") {
        await result.afterCommit?.();
      }
      expect(reported).toEqual([{ id: fall.id, expectedPhase: "HELP_GRACE" }]);
      expect((await incidentOf(fall.id)).status).toBe("ESCALATED_119");
      expect(await closedMessagesOf(fall.id)).toHaveLength(0);
    });

    it("회복 판정·조치가 먼저 사건을 끝냈으면 답을 받지 않는다(조건부 업데이트)", async () => {
      const w = await world();
      const fall = await createIncident(env.db, w.recipientId, "RESOLVED");
      expect((await reply(w, fall.id, "OK")).kind).toBe("NOT_PENDING");
      expect((await reply(w, fall.id, "HELP")).kind).toBe("NOT_PENDING");
      expect(reported).toEqual([]);
    });

    it("누움·도움 요청 사건, 다른 대상자의 사건에는 답을 받지 않는다", async () => {
      const w = await world();
      const lying = await createIncident(env.db, w.recipientId, "NOTIFYING_1ST");
      await env.db.update(incidents).set({ type: "LYING_LONG" }).where(eq(incidents.id, lying.id));
      expect((await reply(w, lying.id, "HELP")).kind).toBe("NOT_PENDING");
      const other = await world();
      expect((await reply(other, lying.id, "OK")).kind).toBe("NOT_FOUND");
    });
  });
});
