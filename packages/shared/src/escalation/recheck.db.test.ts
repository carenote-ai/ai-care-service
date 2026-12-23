import { randomBytes, randomUUID } from "node:crypto";
import { idempotencyKey, POSE_LANDMARKS, type Landmarks, type QueueMessage } from "@ai-care/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuditLog } from "../audit/log.js";
import { createFieldCipher } from "../crypto/field-cipher.js";
import { createAuditStore } from "../db/audit-store.js";
import * as schema from "../db/schema/index.js";
import { createEmergencyCall, emergencyCallPolicyFromConfig } from "../emergency-call/report.js";
import { FakeMock119Transport } from "../emergency-call/webhook.js";
import { createLogger } from "../logger.js";
import { createCombinedDispatcher, createDbFcmTokenStore, createFcmDispatcher, type FcmMessage } from "../notification/fcm-dispatcher.js";
import { createPushSendHandler, pushRetryVisibilitySec } from "../notification/push-send-handler.js";
import { createRecordingDispatcher } from "../notification/recording-dispatcher.js";
import { createPgDedupe } from "../ops-alert/dedupe.js";
import { createOpsAlerter } from "../ops-alert/send.js";
import type { OpsAlertInput } from "../ops-alert/catalog.js";
import { FakeOpsAlertTransport } from "../ops-alert/transport.js";
import { FakePushSender } from "../push/fake-push.js";
import { createChainStepGuard } from "../queue/chain-guard.js";
import { createHandlerRegistry, type ConsumerLoopDeps } from "../queue/consumer-loop.js";
import { processQueueMessage } from "../queue/consumer.js";
import { createEnvelope } from "../queue/envelope.js";
import type { ReceivedMessage } from "../queue/sqs.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createRecipient, createUser } from "../queue/test-fixtures.js";
import { REALTIME_CHANNEL, type RealtimeBusMessage } from "../realtime/bus.js";
import { createIncidentUpdatedNotifier } from "../realtime/incident-updated.js";
import { markDeviceConnected } from "../realtime/presence.js";
import { createMemoryRedisHub, type RedisLike } from "../realtime/redis.js";
import { recordFrameForJudgment, storePostureSummary } from "../realtime/skeleton-store.js";
import { createCallCapGate, type CallCapConfig } from "./call-gate.js";
import { processDlqMessage } from "./dlq.js";
import { createEscalationPhaseRegistry, runEscalationPhase } from "./phase-registry.js";
import { beginRecheck, createRecheckRequester } from "./recheck.js";
import { createRecheckHandlers } from "./recheck-handlers.js";
import { createStepTimeoutHandlers } from "./step-timeout.js";
import { createEscalationTimerGuard, createEscalationTimerHandler } from "./timer-handler.js";
import { escalationTimerKey } from "./timers.js";

// 이슈 #105 완료 조건 7개와 개발 작업 가이드 5-4의 "2차 무응답 → 재확인에서 위험 지속일 때만 119 전환"을 실제 PostgreSQL로 확인합니다.
// SQS는 가짜, Redis는 메모리, 119는 가짜 웹훅(콘솔 로그), 감지 폰 FCM은 가짜입니다. 실제 Discord로는 보내지 않습니다.
// 좌표는 #101의 검사(`recheck.service.ts`, 토큰·연결된 폰·요청 번호·순번·받은 시각)를 통과한 것으로 보고 판정 자료에 바로 넣습니다.
// 받은 시각은 시험의 서버 시계(`clockMs`)이고, 재확인 판정도 같은 시계로 봅니다(기기 시각을 쓰지 않음).

const { auditLogs, devices, emergencyCalls, guardians, incidentDevices, incidentEvents, incidents, notifications, outboxMessages, recipientAssignments, recipients } = schema;
const ADDRESS_DETAIL = "서울특별시 종로구 시험로 12길 301호";
const HEALTH_NOTE = "혈압약 복용 중";
const RECIPIENT_NAME = "시험대상 박순자";
/** 다른 시험이 만든 접수 기록이 시스템 전체 상한에 걸리지 않게 하는 값. 상한 시험만 실제 설정값(5건)을 씁니다. */
const NO_SYSTEM_CAP: Partial<CallCapConfig> = { system_call_max_count: 1000 };

describe.skipIf(!TEST_DB_URL)("재확인과 119 자동 신고 조건, 119 보류와 상한 (#105)", () => {
  let env: QueueTestEnv;
  let lines: string[];
  let clockMs: number;
  let redis: RedisLike;
  let bus: RealtimeBusMessage[];
  const key = randomBytes(32);
  const workerCipher = createFieldCipher({ kind: "local", service: "worker", key });
  const apiCipher = createFieldCipher({ kind: "local", service: "api", key });

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    lines = [];
    clockMs = Date.now();
    redis = createMemoryRedisHub({ now: () => clockMs }).client();
    bus = [];
    await redis.subscribe(REALTIME_CHANNEL, (raw) => void bus.push(JSON.parse(raw) as RealtimeBusMessage));
  });

  const logger = () => createLogger({ service: "test", write: (line) => lines.push(line) });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  const received = (message: QueueMessage): ReceivedMessage => ({
    sqsMessageId: randomUUID(),
    receiptHandle: `handle-${randomUUID()}`,
    body: JSON.stringify(message),
    receiveCount: 1,
  });

  /** 긴급 워커 한 대: 등록표(#103 `READ`·`ACTION` + #105 `RECHECK`·`CALL_HOLD`·`CAP_DEFERRED`), 119 접수 공통 함수(#104) + 1단계 게이트(#105). */
  function worker(options: { alert?: Partial<CallCapConfig>; beforeReport?: (incidentId: string) => Promise<void> } = {}) {
    const opsTransport = new FakeOpsAlertTransport(logger());
    const sendOpsAlert = createOpsAlerter({ transport: opsTransport, dedupe: createPgDedupe(env.tmp.pool), logger: logger(), policy: { attempts: 1, delaysSec: [], timeoutSec: 1 } });
    const devicePush = new FakePushSender(logger());
    const requester = createRecheckRequester({ db: env.db, redis, push: devicePush, config, logger: logger(), nowMs: () => clockMs });
    const mock119 = new FakeMock119Transport(logger());
    const emergency = createEmergencyCall({
      policy: emergencyCallPolicyFromConfig(config),
      transport: mock119,
      cipher: workerCipher,
      audit: createAuditLog({ store: createAuditStore(env.db) }),
      auditTimeoutMs: config.audit.fallback_save_timeout_sec * 1000,
      sendOpsAlert,
      logger: logger(),
      adminWebBaseUrl: "https://admin.example.test",
      gate: createCallCapGate({ alert: { ...config.alert, ...options.alert }, logger: logger(), sendOpsAlert }),
    });
    const registry = createEscalationPhaseRegistry(
      createStepTimeoutHandlers({ alert: config.alert, logger: logger(), requester }),
      createRecheckHandlers({
        config,
        logger: logger(),
        requester,
        sendOpsAlert,
        escalateTo119: async (incident, trigger) => {
          await options.beforeReport?.(incident.id);
          await emergency.report(env.outbox, { incidentId: incident.id, trigger });
        },
      }),
    );
    const timerGuard = createEscalationTimerGuard(env.db);
    const deps: ConsumerLoopDeps<unknown> = {
      db: env.db,
      sqs: { receive: async () => [], delete: async () => undefined },
      queue: "EMERGENCY",
      handler: createHandlerRegistry({ ESCALATION_TIMER: createEscalationTimerHandler({ db: env.db, outbox: env.outbox, registry, sendOpsAlert, logger: logger() }) }),
      logger: logger(),
      shouldProcess: timerGuard,
    };
    return { process: (message: QueueMessage) => processQueueMessage(deps, received(message)), registry, requester, devicePush, mock119, opsTransport, emergency };
  }

  interface World {
    incidentId: string;
    recipientId: string;
    first: string;
    second: string;
    guardian: string;
    deviceIds: string[];
    traceId: string;
  }

  /**
   * 1·2차 담당자, 보호자, 감지 기기(`cameras`대)가 있는 대상자의 사건.
   * 기본은 2차 진행 중이고 2단계 확인 타이머가 막 만료된 사건(`NOTIFYING_2ND`, 2단계, `READ`, 마감 지남)입니다.
   * `late`면 #100이 만든 늦게 도착한 기록의 사건(`NOTIFYING_1ST`, 단계 없음, 다음 동작 `RECHECK`)입니다.
   */
  async function world(options: { cameras?: number; score?: number; verification?: "OK" | "MISMATCH"; late?: boolean } = {}): Promise<World> {
    const { agency, user: first } = await createUser(env.db);
    const { user: second } = await createUser(env.db);
    const { user: guardian } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    await env.db
      .update(recipients)
      .set({ name: RECIPIENT_NAME, addressDetailEnc: await apiCipher.encrypt("address", ADDRESS_DETAIL), healthNotesEnc: await apiCipher.encrypt("health", HEALTH_NOTE) })
      .where(eq(recipients.id, recipient.id));
    await env.db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient.id, userId: second.id, alertPriority: 2 },
    ]);
    await env.db.insert(guardians).values({ recipientId: recipient.id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
    const deviceRows = await env.db
      .insert(devices)
      .values(
        Array.from({ length: options.cameras ?? 1 }, (_, i) => ({
          recipientId: recipient.id,
          location: i === 0 ? ("BEDROOM" as const) : ("LIVING_ROOM" as const),
          label: i === 0 ? "안방" : "거실",
          status: "ACTIVE" as const,
          tokenId: randomUUID(),
          appVersion: "1.0.0",
          fcmToken: `fcm-test-${randomUUID()}`,
        })),
      )
      .returning({ id: devices.id });
    const traceId = `trace-${randomUUID()}`;
    const now = new Date((await env.tmp.pool.query<{ now: Date }>("SELECT now() AS now")).rows[0]!.now);
    const [incident] = await env.db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261207-${randomUUID().slice(0, 8)}`,
        recipientId: recipient.id,
        type: "FALL",
        status: "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        isTest: true,
        traceId,
        sourceEventId: randomUUID(),
        detectedAt: new Date(now.getTime() - 180_000),
        receivedAt: new Date(now.getTime() - 180_000),
        score: options.score ?? 85,
        verification: options.verification ?? "OK",
        ...(options.late
          ? { lateBySec: 700, deviceSentAt: new Date(now.getTime() - 180_500), currentStep: null, timerPhase: "RECHECK" as const, timerDueAt: new Date(now.getTime() + 30_000) }
          : { status: "NOTIFYING_2ND" as const, currentStep: 2, stepEnteredAt: new Date(now.getTime() - 61_000), timerPhase: "READ" as const, timerDueAt: new Date(now.getTime() - 1000) }),
      })
      .returning();
    await env.db.insert(incidentDevices).values({ incidentId: incident!.id, deviceId: deviceRows[0]!.id, eventId: randomUUID(), eventType: "FALL_DETECTED", detectedAt: incident!.detectedAt });
    return { incidentId: incident!.id, recipientId: recipient.id, first: first.id, second: second.id, guardian: guardian.id, deviceIds: deviceRows.map((d) => d.id), traceId };
  }

  const incidentOf = async (id: string) => (await env.db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const callsOf = (incidentId: string) => env.db.select().from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId));
  const notesOf = (incidentId: string) => env.db.select().from(notifications).where(eq(notifications.incidentId, incidentId)).orderBy(asc(notifications.createdAt));
  const eventsOf = (incidentId: string) => env.db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, incidentId)).orderBy(asc(incidentEvents.createdAt));
  const queued = async (incidentId: string, type: QueueMessage["type"]) =>
    (await env.db.select().from(outboxMessages).orderBy(asc(outboxMessages.createdAt)))
      .filter((row) => row.messageType === type && (row.envelope as QueueMessage).incidentId === incidentId)
      .map((row) => ({ message: row.envelope as QueueMessage, delaySec: row.delaySec }));
  const timers = async (incidentId: string, phase: string) =>
    (await queued(incidentId, "ESCALATION_TIMER")).filter((t) => t.message.type === "ESCALATION_TIMER" && t.message.payload.phase === phase);
  const lastTimer = async (incidentId: string, phase: string) => (await timers(incidentId, phase)).at(-1)!.message;
  const commands = () => bus.filter((m): m is Extract<RealtimeBusMessage, { kind: "DEVICE_COMMAND" }> => m.kind === "DEVICE_COMMAND" && m.type === "RECHECK_REQUEST");

  /** 2단계 확인 타이머 메시지(#103이 등록한 것과 같은 모양) */
  async function readTimerOf(w: World): Promise<QueueMessage> {
    const incident = await incidentOf(w.incidentId);
    return createEnvelope({
      type: "ESCALATION_TIMER",
      idempotencyKey: escalationTimerKey(w.incidentId, 2, "READ"),
      traceId: w.traceId,
      incidentId: w.incidentId,
      payload: { step: 2, phase: "READ", seq: 0, dueAt: incident.timerDueAt!.toISOString() },
    });
  }

  /** 33개 관절 좌표. `wiggle`만큼 팔다리(손목·발목)를 흔듭니다. */
  function landmarks(lying: boolean, wiggle = 0): Landmarks {
    return POSE_LANDMARKS.map((name, i) => {
      const isLimb = /WRIST|ANKLE|ELBOW|KNEE/.test(name);
      const x = lying ? 0.2 + (i / POSE_LANDMARKS.length) * 0.6 : 0.5;
      const y = lying ? 0.85 : 0.2 + (i / POSE_LANDMARKS.length) * 0.6;
      return [Math.min(1, Math.max(0, x + (isLimb ? wiggle : 0))), Math.min(1, Math.max(0, y + (isLimb ? wiggle : 0))), 0];
    }) as Landmarks;
  }

  /** 검사를 통과한 재확인 좌표를 `fromSecAgo`초 전부터 지금까지 0.2초마다 넣습니다. */
  async function frames(w: World, deviceIndex: number, posture: "LYING" | "SITTING" | "STANDING" | "SIT_OR_STAND" | "UNKNOWN", options: { fromSecAgo?: number; toSecAgo?: number; isMoving?: boolean } = {}) {
    const incident = await incidentOf(w.incidentId);
    const from = clockMs - (options.fromSecAgo ?? 6) * 1000;
    const to = clockMs - (options.toSecAgo ?? 0) * 1000;
    let seq = 0;
    for (let t = from; t <= to; t += 200) {
      seq += 1;
      await recordFrameForJudgment(
        redis,
        {
          incidentId: w.incidentId,
          deviceId: w.deviceIds[deviceIndex]!,
          posture,
          lm: landmarks(posture === "LYING", options.isMoving ? (seq % 2 === 0 ? 0.08 : -0.08) : 0),
          recheckRequestId: incident.recheckRequestId,
          seq,
          receivedAtMs: t,
        },
        { recoveryHoldSec: config.alert.recovery_hold_sec, frameGapSec: config.alert.unobserved_frame_gap_sec },
      );
    }
  }

  /** 조치 API(#108)의 현장 출동(`ON_SITE`)과 같은 갱신: 체인을 멈추고 `RESOLVED`(종료 수단 `VISIT`). 2차 진행 중일 때만 바꿉니다. */
  async function actOnSite(incidentId: string) {
    await env.db
      .update(incidents)
      .set({ status: "RESOLVED", closeMethod: "VISIT", closedAt: new Date(), chainStoppedAt: new Date(), timerPhase: null, timerDueAt: null })
      .where(and(eq(incidents.id, incidentId), eq(incidents.status, "NOTIFYING_2ND")));
  }

  /** 2단계 확인 타이머를 만료시켜 재확인을 시작합니다. */
  async function startRecheck(w: World, app: ReturnType<typeof worker>) {
    expect(await app.process(await readTimerOf(w))).toBe("PROCESSED");
    await tick();
    return incidentOf(w.incidentId);
  }

  /** 지금 시각으로 대상자에게 자동 신고 기록 `count`건(다른 사건)을 만듭니다(하루 상한·전체 상한 준비). */
  async function seedCalls(recipientId: string, count: number) {
    for (let i = 0; i < count; i += 1) {
      const [other] = await env.db
        .insert(incidents)
        .values({
          displayNo: `FALL-20261207-${randomUUID().slice(0, 8)}`,
          recipientId,
          type: "FALL",
          status: "ESCALATED_119",
          escalationMode: "CHAIN",
          isTest: true,
          traceId: randomUUID(),
          sourceEventId: randomUUID(),
          detectedAt: new Date(),
          receivedAt: new Date(),
        })
        .returning({ id: incidents.id });
      await env.db.insert(emergencyCalls).values({ incidentId: other!.id, trigger: "NO_RESPONSE", payloadEnc: "seed" });
    }
  }

  describe("재확인 시작과 판정 (할 일 1·2, 완료 조건 1·2·3)", () => {
    it("2차 무응답이면 재확인 요청 번호·마감·재확인 타이머를 한 번에 두고, 커밋한 뒤 RECHECK_REQUEST와 끊긴 기기의 CHECK_STATE를 보낸다", async () => {
      const w = await world({ cameras: 2 });
      const app = worker({ alert: NO_SYSTEM_CAP });
      await markDeviceConnected(redis, w.deviceIds[0]!, "conn-1", 60);
      const incident = await startRecheck(w, app);

      expect(incident).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "RECHECK", recheckResult: null });
      expect(incident.recheckRequestId).not.toBeNull();
      expect(incident.timerDueAt!.getTime() - incident.recheckStartedAt!.getTime()).toBe(config.alert.recheck_sec * 1000);
      const [timer] = await timers(w.incidentId, "RECHECK");
      expect(timer).toMatchObject({ delaySec: config.alert.recheck_sec });
      expect(timer!.message.idempotencyKey).toBe(`ESCALATION_TIMER:${w.incidentId}:2:RECHECK`);
      expect(commands()).toHaveLength(1);
      expect(commands()[0]).toMatchObject({ payload: { incidentId: w.incidentId, recheckRequestId: incident.recheckRequestId } });
      expect([...commands()[0]!.deviceIds].sort()).toEqual([...w.deviceIds].sort());
      // 붙어 있는 기기(0번)는 WebSocket으로 받고, 끊긴 기기(1번)에만 FCM `CHECK_STATE`가 갑니다. 지시 내용은 싣지 않습니다.
      expect(app.devicePush.sent).toEqual([{ token: expect.any(String), data: { command: "CHECK_STATE" } }]);
    });

    it("1·2차 모두 응답이 없고 누운 채 팔다리를 움직이는 좌표면 위험 지속이고, 119(모의) 접수가 1건 생긴다. 같은 타이머가 다시 와도 1건이다", async () => {
      const w = await world();
      const app = worker({ alert: NO_SYSTEM_CAP });
      await startRecheck(w, app);
      await frames(w, 0, "LYING", { isMoving: true });
      const recheckTimer = await lastTimer(w.incidentId, "RECHECK");

      expect(await app.process(recheckTimer)).toBe("PROCESSED");
      const incident = await incidentOf(w.incidentId);
      expect(incident).toMatchObject({ status: "ESCALATED_119", recheckResult: "DANGER_PERSISTS" });
      expect(await callsOf(w.incidentId)).toEqual([expect.objectContaining({ trigger: "NO_RESPONSE" })]);
      expect(app.mock119.sent).toHaveLength(1);
      const recheck = (await eventsOf(w.incidentId)).find((e) => e.kind === "RECHECK");
      expect(recheck?.detail).toMatchObject({ result: "DANGER_PERSISTS", reason: "NOT_UPRIGHT", isAutoCallEligible: true });

      expect(await app.process(recheckTimer)).not.toBe("PROCESSED");
      expect(await callsOf(w.incidentId)).toHaveLength(1);
      expect(app.mock119.sent).toHaveLength(1);
    });

    it("접수 내용에 건강정보가 없다(이름·주소·나이·성별·감지 시각·상황만). Discord 메시지에는 이름·주소도 없다", async () => {
      const w = await world();
      const app = worker({ alert: NO_SYSTEM_CAP });
      await startRecheck(w, app);
      await frames(w, 0, "LYING");
      await app.process(await lastTimer(w.incidentId, "RECHECK"));

      const [call] = await callsOf(w.incidentId);
      const payload = JSON.parse(await apiCipher.decrypt("emergency_call", call!.payloadEnc!)) as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual(["address", "age", "detectedAt", "gender", "name", "situation"]);
      expect(payload.situation).toContain("재확인 위험 지속");
      expect(JSON.stringify(payload)).not.toContain(HEALTH_NOTE);
      expect(JSON.stringify(payload)).not.toMatch(/health|혈압|복용/i);
      expect(app.mock119.sent.join("\n")).not.toContain(RECIPIENT_NAME);
      expect(app.mock119.sent.join("\n")).not.toContain(HEALTH_NOTE);
    });

    it("재확인이 회복이면 119가 나가지 않고 회복 확인 대기가 된다. 카메라 2대 중 1대만 회복을 봐도 회복이다", async () => {
      const w = await world({ cameras: 2 });
      const app = worker({ alert: NO_SYSTEM_CAP });
      await startRecheck(w, app);
      await frames(w, 0, "LYING");
      await frames(w, 1, "SITTING", { fromSecAgo: config.alert.recovery_hold_sec + 1 });

      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      const incident = await incidentOf(w.incidentId);
      expect(incident).toMatchObject({ status: "RECOVERY_PENDING", recheckResult: "RECOVERED", timerPhase: "RECOVERY_RENOTICE" });
      expect(incident.chainStoppedAt).not.toBeNull();
      expect(incident.recoveredAt).not.toBeNull();
      expect(incident.timerDueAt!.getTime() - incident.chainStoppedAt!.getTime()).toBe(config.alert.recovery_renotice_min * 60_000);
      expect(await callsOf(w.incidentId)).toHaveLength(0);
      expect(app.mock119.sent).toHaveLength(0);
      // 회복 통보(#109): 2단계이므로 1·2차와 보호자(공유 알림을 켠 대상자)에게 일반 채널로 한 번씩 갑니다.
      const notes = await notesOf(w.incidentId);
      expect(notes.map((n) => n.type)).toEqual(["INCIDENT_RECOVERED", "INCIDENT_RECOVERED", "INCIDENT_RECOVERED"]);
      expect(notes.map((n) => n.userId).sort()).toEqual([w.first, w.second, w.guardian].sort());
    });

    describe("실시간 좌표 없이 자세 요약만 있을 때 (F-ESC-11, #177)", () => {
      /** 지금 요청 번호로 검사를 통과한 요약을 `secAgo`초 전에 받았다고 둡니다. */
      async function summary(w: World, posture: "LYING" | "SIT_OR_STAND" | "NOT_VISIBLE", secAgo = 5) {
        const incident = await incidentOf(w.incidentId);
        await storePostureSummary(redis, w.incidentId, { deviceId: w.deviceIds[0]!, requestId: incident.recheckRequestId, posture, receivedAtMs: clockMs - secAgo * 1000 });
      }

      it("요약이 누움이면 위험 지속이고 119(모의) 접수가 1건 생긴다. 사건 이력의 사유는 SUMMARY_DANGER", async () => {
        const w = await world();
        const app = worker({ alert: NO_SYSTEM_CAP });
        await startRecheck(w, app);
        await summary(w, "LYING");

        expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119", recheckResult: "DANGER_PERSISTS" });
        expect(await callsOf(w.incidentId)).toEqual([expect.objectContaining({ trigger: "NO_RESPONSE" })]);
        expect((await eventsOf(w.incidentId)).find((e) => e.kind === "RECHECK")?.detail).toMatchObject({ result: "DANGER_PERSISTS", reason: "SUMMARY_DANGER" });
      });

      it("요약이 앉음·섬이면 회복이라 119가 나가지 않고 회복 확인 대기가 된다(요약만으로 회복을 판정해도 되는지는 보안 확인 전)", async () => {
        const w = await world();
        const app = worker({ alert: NO_SYSTEM_CAP });
        await startRecheck(w, app);
        await summary(w, "SIT_OR_STAND");

        expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "RECOVERY_PENDING", recheckResult: "RECOVERED" });
        expect(await callsOf(w.incidentId)).toHaveLength(0);
      });

      it("실시간 좌표가 10초 안에 있으면 요약은 쓰지 않는다(좌표는 위험 지속, 요약은 앉음)", async () => {
        const w = await world();
        const app = worker({ alert: NO_SYSTEM_CAP });
        await startRecheck(w, app);
        await frames(w, 0, "LYING");
        await summary(w, "SIT_OR_STAND");

        expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119", recheckResult: "DANGER_PERSISTS" });
        expect((await eventsOf(w.incidentId)).find((e) => e.kind === "RECHECK")?.detail).toMatchObject({ reason: "NOT_UPRIGHT" });
      });

      it("받은 지 40초가 넘은 요약은 쓰지 않아 판정 불가다", async () => {
        const w = await world();
        const app = worker({ alert: NO_SYSTEM_CAP });
        await startRecheck(w, app);
        await summary(w, "LYING", config.alert.recheck_summary_stale_sec + 1);

        expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "RECHECK", recheckResult: null });
        expect((await eventsOf(w.incidentId)).find((e) => e.kind === "RECHECK")?.detail).toMatchObject({ result: "UNKNOWN", reason: "NO_VERIFIED_FRAME" });
        expect(await callsOf(w.incidentId)).toHaveLength(0);
      });
    });

    it("재확인 중 받은 좌표가 10초보다 오래됐으면 판정 불가가 되고, 새 요청 번호로 RECHECK_REQUEST와 CHECK_STATE(붙은 기기 포함)가 나간다", async () => {
      const w = await world();
      const app = worker({ alert: NO_SYSTEM_CAP });
      await markDeviceConnected(redis, w.deviceIds[0]!, "conn-1", 60);
      const before = await startRecheck(w, app);
      expect(app.devicePush.sent).toHaveLength(0);
      await frames(w, 0, "LYING", { fromSecAgo: 20, toSecAgo: config.alert.recheck_stale_sec + 1 });

      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      await tick();
      const after = await incidentOf(w.incidentId);
      expect(after).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "RECHECK", recheckResult: null });
      expect(after.recheckRequestId).not.toBe(before.recheckRequestId);
      expect((await eventsOf(w.incidentId)).find((e) => e.kind === "RECHECK")?.detail).toMatchObject({ result: "UNKNOWN", reason: "STALE" });
      expect(commands().map((c) => c.payload.recheckRequestId)).toEqual([before.recheckRequestId, after.recheckRequestId]);
      expect(app.devicePush.sent).toEqual([{ token: expect.any(String), data: { command: "CHECK_STATE" } }]);
      // 다시 건 재확인 타이머는 키가 달라 처음 것에 막히지 않습니다.
      const keys = (await timers(w.incidentId, "RECHECK")).map((t) => t.message.idempotencyKey);
      expect(new Set(keys).size).toBe(2);
      expect(await callsOf(w.incidentId)).toHaveLength(0);

      // 새 요청에 누운 좌표가 오면 그다음 판정에서 119로 갑니다.
      await frames(w, 0, "LYING");
      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
    });

    it("재확인 마감 전에 조치로 체인이 멈췄으면(조치와 타이머 동시 도착) 아무것도 하지 않는다", async () => {
      const w = await world();
      const app = worker({ alert: NO_SYSTEM_CAP });
      await startRecheck(w, app);
      await frames(w, 0, "LYING");
      await env.db.update(incidents).set({ status: "RESOLVED", timerPhase: null, timerDueAt: null, closedAt: new Date() }).where(eq(incidents.id, w.incidentId));

      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).not.toBe("PROCESSED");
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "RESOLVED" });
      expect(await callsOf(w.incidentId)).toHaveLength(0);
    });

    it("위험 지속을 커밋한 뒤 119를 부르기 직전에 담당자가 현장 출동으로 조치하면(RESOLVED) 무응답 119가 나가지 않는다(독립 검토 1번)", async () => {
      const w = await world();
      const app = worker({ alert: NO_SYSTEM_CAP, beforeReport: actOnSite });
      await startRecheck(w, app);
      await frames(w, 0, "LYING", { isMoving: true });

      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "RESOLVED", closeMethod: "VISIT" });
      expect(await callsOf(w.incidentId)).toHaveLength(0);
      expect(app.mock119.sent).toHaveLength(0);
      expect((await notesOf(w.incidentId)).filter((n) => n.type === "INCIDENT_ESCALATED_119" || n.type === "INCIDENT_NO_RESPONSE")).toHaveLength(0);
    });

    it("위험 지속을 커밋한 뒤 119 전에 멈추면(접수 함수가 던짐) 같은 트랜잭션에 넣은 재확인 타이머가 재확인부터 다시 해 119까지 이어진다(독립 검토 2번)", async () => {
      const w = await world();
      let isCrashing = true;
      const app = worker({
        alert: NO_SYSTEM_CAP,
        beforeReport: async () => {
          if (isCrashing) {
            throw new Error("시험: 119를 부르기 전에 멈춤");
          }
        },
      });
      await startRecheck(w, app);
      await frames(w, 0, "LYING");
      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      const stuck = await incidentOf(w.incidentId);
      expect(stuck).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "RECHECK", recheckResult: "DANGER_PERSISTS" });
      expect(await callsOf(w.incidentId)).toHaveLength(0);

      // 위험 지속을 남긴 트랜잭션에 다음 재확인 타이머가 들어갔다(마감 = 사건의 마감, 키는 앞 것과 다름).
      const rechecks = await timers(w.incidentId, "RECHECK");
      expect(rechecks).toHaveLength(2);
      const safety = rechecks[1]!.message;
      expect(safety.type === "ESCALATION_TIMER" && safety.payload.dueAt).toBe(stuck.timerDueAt!.toISOString());
      expect(new Set(rechecks.map((t) => t.message.idempotencyKey)).size).toBe(2);

      // 그 타이머가 #107 없이 재확인부터 다시 시작합니다.
      isCrashing = false;
      expect(await app.process(safety)).toBe("PROCESSED");
      await tick();
      const restarted = await incidentOf(w.incidentId);
      expect(restarted).toMatchObject({ timerPhase: "RECHECK", recheckResult: null });
      expect(restarted.recheckRequestId).not.toBe(stuck.recheckRequestId);
      await frames(w, 0, "LYING");
      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
      expect(await callsOf(w.incidentId)).toHaveLength(1);
    });

    it("위험 지속 뒤 정상으로 119가 나가면 같이 넣은 재확인 타이머는 지난 타이머로 버려진다", async () => {
      const w = await world();
      const app = worker({ alert: NO_SYSTEM_CAP });
      await startRecheck(w, app);
      await frames(w, 0, "LYING");
      await app.process(await lastTimer(w.incidentId, "RECHECK"));
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("SKIPPED");
      expect(await callsOf(w.incidentId)).toHaveLength(1);
    });

    it("의심 점수가 높은 점수 기준보다 낮은 낙상은 위험 지속이어도 119를 보내지 않는다", async () => {
      const w = await world({ score: config.fall.high_score_threshold - 1 });
      const app = worker({ alert: NO_SYSTEM_CAP });
      await startRecheck(w, app);
      await frames(w, 0, "LYING");

      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", recheckResult: "DANGER_PERSISTS", timerPhase: null });
      expect((await eventsOf(w.incidentId)).find((e) => e.kind === "RECHECK")?.detail).toMatchObject({ isAutoCallEligible: false });
      expect(await callsOf(w.incidentId)).toHaveLength(0);
    });

    it("그 사건은 조용히 멈추지 않고 운영 알림이 1건 가며, 사건 이력에 사유가 남는다. 알림에는 이름·주소·전화번호·건강정보가 없다 (#298)", async () => {
      const w = await world({ score: config.fall.high_score_threshold - 1 });
      const app = worker({ alert: NO_SYSTEM_CAP });
      await startRecheck(w, app);
      await frames(w, 0, "LYING");
      await app.process(await lastTimer(w.incidentId, "RECHECK"));

      expect(await callsOf(w.incidentId)).toHaveLength(0);
      expect(app.opsTransport.sent).toHaveLength(1);
      const text = app.opsTransport.sent[0]!;
      expect(text).toContain("AUTO_CALL_NOT_ELIGIBLE");
      expect(text).toContain(w.incidentId);
      expect(text).toContain("SCORE_BELOW_HIGH_THRESHOLD");
      for (const secret of [RECIPIENT_NAME, ADDRESS_DETAIL, HEALTH_NOTE]) {
        expect(text).not.toContain(secret);
      }
      // 사건 ID(UUID)는 숫자만 있는 조각이 이어지면 전화번호 모양으로 잡힙니다(예: `…0012-3456-4789-…`, 무작위 UUID의 약 3%).
      // 위에서 사건 ID가 들어 있는 것은 확인했으니, 사건 ID 자리를 지운 글에서 전화번호 모양이 없는지 봅니다(#637).
      expect(text.replaceAll(w.incidentId, "<사건 ID>")).not.toMatch(/\d{2,4}-\d{3,4}-\d{4}/);
      expect((await eventsOf(w.incidentId)).find((e) => e.kind === "RECHECK")?.detail).toMatchObject({
        isAutoCallEligible: false,
        autoCallBlockedReason: "SCORE_BELOW_HIGH_THRESHOLD",
      });
    });

    it("같은 사건이 그 분기를 두 번 지나도 운영 알림은 1건이다 (#298)", async () => {
      const w = await world({ score: config.fall.high_score_threshold - 1 });
      const app = worker({ alert: NO_SYSTEM_CAP });
      await startRecheck(w, app);
      await frames(w, 0, "LYING");
      const timer = await lastTimer(w.incidentId, "RECHECK");
      await app.process(timer);
      expect(app.opsTransport.sent).toHaveLength(1);

      // 다음 동작이 다시 재확인으로 돌아온 경우(같은 재확인 요청 번호)를 만들어 같은 분기를 한 번 더 지나게 합니다.
      await env.db.update(incidents).set({ timerPhase: "RECHECK", timerDueAt: new Date(Date.now() - 1000) }).where(eq(incidents.id, w.incidentId));
      await app.process(timer);
      expect(app.opsTransport.sent).toHaveLength(1);
      expect(await callsOf(w.incidentId)).toHaveLength(0);
    });

    it("높은 점수 기준을 채운 낙상은 이 운영 알림이 가지 않는다 (#298)", async () => {
      const w = await world({ score: config.fall.high_score_threshold });
      const app = worker({ alert: NO_SYSTEM_CAP });
      await startRecheck(w, app);
      await frames(w, 0, "LYING");
      await app.process(await lastTimer(w.incidentId, "RECHECK"));
      expect(app.opsTransport.sent.filter((t) => t.includes("AUTO_CALL_NOT_ELIGIBLE"))).toHaveLength(0);
    });
  });

  describe("위험 지속인데 자동 신고 조건을 못 채운 사건의 1·2차 동시 긴급 알림 (#343)", () => {
    const TITLE = "[위험 지속] 확인 필요";
    /** 이 분기에서 만든 1·2차 동시 알림(2차 단계 알림 `STEP_SECOND`와 가르려고 고정 제목으로 고릅니다) */
    const alertsOf = async (incidentId: string) => (await notesOf(incidentId)).filter((n) => n.title === TITLE);

    /** 점수가 기준 미만인 낙상을 2차 무응답 → 재확인 → 위험 지속까지 보냅니다. */
    async function notEligible(w: World, app: ReturnType<typeof worker>) {
      await startRecheck(w, app);
      await frames(w, 0, "LYING");
      const timer = await lastTimer(w.incidentId, "RECHECK");
      expect(await app.process(timer)).toBe("PROCESSED");
      await tick();
      return timer;
    }

    it("1·2차 담당자 각각에게 INCIDENT_STEP 긴급 알림(step 2)이 하나씩 생기고, 운영 알림은 1건, 119 접수는 없다", async () => {
      const w = await world({ score: config.fall.high_score_threshold - 1 });
      const app = worker({ alert: NO_SYSTEM_CAP });
      await notEligible(w, app);

      const alerts = await alertsOf(w.incidentId);
      expect(alerts.map((n) => n.userId).sort()).toEqual([w.first, w.second].sort());
      for (const n of alerts) {
        expect(n).toMatchObject({ type: "INCIDENT_STEP", channel: "EMERGENCY", step: 2, status: "QUEUED" });
      }
      // 보호자에게는 보내지 않습니다.
      expect((await notesOf(w.incidentId)).filter((n) => n.userId === w.guardian)).toHaveLength(0);
      // 알림 요청은 사건 변경과 같은 트랜잭션의 아웃박스(PUSH_SEND, 긴급)로 들어갑니다.
      const pushes = (await queued(w.incidentId, "PUSH_SEND")).filter((p) => p.message.type === "PUSH_SEND" && alerts.some((n) => n.id === p.message.payload.notificationId));
      expect(pushes).toHaveLength(2);
      for (const p of pushes) {
        expect(p.message.payload).toMatchObject({ step: 2, target: "ASSIGNEE" });
        expect(p.message.idempotencyKey).toContain("PUSH_SEND");
      }
      expect(app.opsTransport.sent.filter((s) => s.includes("AUTO_CALL_NOT_ELIGIBLE"))).toHaveLength(1);
      expect(await callsOf(w.incidentId)).toHaveLength(0);
      expect(app.mock119.sent).toHaveLength(0);
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", recheckResult: "DANGER_PERSISTS", timerPhase: null });
    });

    it("알림 문구와 푸시 데이터에 대상자 이름·주소·점수·건강정보가 없다", async () => {
      const w = await world({ score: config.fall.high_score_threshold - 1 });
      const app = worker({ alert: NO_SYSTEM_CAP });
      await notEligible(w, app);

      const alerts = await alertsOf(w.incidentId);
      expect(alerts).toHaveLength(2);
      const pushes = (await queued(w.incidentId, "PUSH_SEND")).filter((p) => p.message.type === "PUSH_SEND" && alerts.some((n) => n.id === p.message.payload.notificationId));
      const texts = [...alerts.map((n) => `${n.title} ${n.body}`), ...pushes.map((p) => JSON.stringify(p.message))];
      for (const text of texts) {
        for (const secret of [RECIPIENT_NAME, ADDRESS_DETAIL, HEALTH_NOTE]) {
          expect(text).not.toContain(secret);
        }
      }
      // 문구에는 119 밖의 숫자(점수 등)가 없고, 푸시 데이터에는 알림 ID·단계·수신자 종류만 있습니다.
      for (const n of alerts) {
        expect(`${n.title} ${n.body}`.replaceAll("119", "")).not.toMatch(/\d/);
      }
      for (const p of pushes) {
        expect(Object.keys(p.message.payload).sort()).toEqual(["notificationId", "step", "target"]);
        expect(JSON.stringify(p.message)).not.toMatch(/score|title|body|name|address/i);
      }
    });

    it("같은 사건에서 재확인 처리기가 두 번 돌아도 1·2차 알림은 사람마다 한 번이다", async () => {
      const w = await world({ score: config.fall.high_score_threshold - 1 });
      const app = worker({ alert: NO_SYSTEM_CAP });
      const timer = await notEligible(w, app);
      expect(await alertsOf(w.incidentId)).toHaveLength(2);

      // 같은 메시지가 다시 와도(조건부 업데이트에서 걸러짐) 늘지 않습니다.
      await app.process(timer);
      expect(await alertsOf(w.incidentId)).toHaveLength(2);

      // 같은 재확인 요청 번호로 다음 동작이 다시 재확인이 된 경우를 만들고, 주기 점검(#107)이 부를 처리기를 직접 불러
      // 위험 지속 분기를 실제로 한 번 더 지나게 합니다(같은 타이머 메시지는 중복 방지 키로 이미 걸러짐).
      const recheckResultCount = async () => (await eventsOf(w.incidentId)).filter((e) => e.kind === "RECHECK").length;
      const before = await recheckResultCount();
      // 보낸 사람은 재확인 결과 이력에 남습니다. 중복 확인은 이 이력으로 하므로, 그사이 문구(제목)를 고쳐도 다시 가지 않습니다.
      expect((await eventsOf(w.incidentId)).find((e) => e.kind === "RECHECK" && (e.detail as Record<string, unknown>).isAutoCallEligible === false)?.detail).toMatchObject({
        notEligibleAlertUserIds: expect.arrayContaining([w.first, w.second]),
      });
      const firstIds = (await alertsOf(w.incidentId)).map((n) => n.id);
      await env.db.update(notifications).set({ title: "[바뀐 제목] 확인 필요" }).where(sql`${notifications.id} IN (${sql.join(firstIds.map((id) => sql`${id}`), sql`, `)})`);
      await env.db.update(incidents).set({ timerPhase: "RECHECK", timerDueAt: new Date(Date.now() - 1000), recheckResult: null }).where(eq(incidents.id, w.incidentId));
      const result = await env.outbox.transaction((ctx) => runEscalationPhase(ctx, app.registry, { incidentId: w.incidentId }));
      expect(result).toMatchObject({ kind: "ADVANCED", phase: "RECHECK" });
      if (result.kind === "ADVANCED") {
        await result.afterCommit?.();
      }
      await tick();
      expect(await recheckResultCount()).toBe(before + 1);
      // 새 알림 행이 없고(지금 제목의 행 0개), 앞서 보낸 두 행만 있습니다.
      expect(await alertsOf(w.incidentId)).toHaveLength(0);
      const alerts = (await notesOf(w.incidentId)).filter((n) => firstIds.includes(n.id));
      expect(alerts.map((n) => n.userId).sort()).toEqual([w.first, w.second].sort());
      expect(app.opsTransport.sent.filter((s) => s.includes("AUTO_CALL_NOT_ELIGIBLE"))).toHaveLength(1);
      expect(await callsOf(w.incidentId)).toHaveLength(0);
    });

    it("1·2차 가운데 한 명만 배정돼 있으면 그 사람에게만 간다", async () => {
      const w = await world({ score: config.fall.high_score_threshold - 1 });
      await env.db.delete(recipientAssignments).where(and(eq(recipientAssignments.recipientId, w.recipientId), eq(recipientAssignments.alertPriority, 2)));
      const app = worker({ alert: NO_SYSTEM_CAP });
      await notEligible(w, app);

      const alerts = await alertsOf(w.incidentId);
      expect(alerts.map((n) => n.userId)).toEqual([w.first]);
      expect(await callsOf(w.incidentId)).toHaveLength(0);
    });

    it("같은 사람이 1·2차 양쪽이면 한 번만 간다: DB가 한 대상자에 같은 사람을 두 번 배정하지 못하게 막아, 그 사람에게 알림은 1건이다", async () => {
      const w = await world({ score: config.fall.high_score_threshold - 1 });
      // 2차 자리를 1차 담당자로 바꾸려 하면 `recipient_assignments`의 (대상자, 사용자) 유일 제약에 걸립니다.
      await env.db.delete(recipientAssignments).where(and(eq(recipientAssignments.recipientId, w.recipientId), eq(recipientAssignments.alertPriority, 2)));
      await expect(env.db.insert(recipientAssignments).values({ recipientId: w.recipientId, userId: w.first, alertPriority: 2 })).rejects.toThrow();
      const app = worker({ alert: NO_SYSTEM_CAP });
      await notEligible(w, app);

      const alerts = await alertsOf(w.incidentId);
      expect(alerts.filter((n) => n.userId === w.first)).toHaveLength(1);
      expect(alerts).toHaveLength(1);
    });

    it("높은 점수 기준을 채운 낙상은 이 알림이 생기지 않고 119로 넘어간다", async () => {
      const w = await world({ score: config.fall.high_score_threshold });
      const app = worker({ alert: NO_SYSTEM_CAP });
      await startRecheck(w, app);
      await frames(w, 0, "LYING");
      await app.process(await lastTimer(w.incidentId, "RECHECK"));
      expect(await alertsOf(w.incidentId)).toHaveLength(0);
      expect(await callsOf(w.incidentId)).toHaveLength(1);
    });

    /**
     * 긴급 워커의 `PUSH_SEND` 처리(실제 FCM 발송기, 토큰은 DB에서 읽음)로 같은 메시지를 수신 횟수 1·2·3으로 받습니다. 세 번 모두 실패하면 SQS가 DLQ로 옮깁니다.
     * FCM 클라이언트는 불리면 기록만 합니다(#562).
     */
    async function receiveUntilDlq(message: QueueMessage, fcmSent: FcmMessage[]) {
      const notifyIncidentUpdated = createIncidentUpdatedNotifier({ redis, logger: logger() });
      const dispatcher = createCombinedDispatcher(
        createRecordingDispatcher({ db: env.db, notifyIncidentUpdated, logger: logger() }),
        createFcmDispatcher({
          tokens: createDbFcmTokenStore(env.db),
          client: { send: async (m) => (fcmSent.push(m), { ok: true }) },
          config: { fcmTimeoutSec: config.alert.fcm_timeout_sec, pushTtlSec: config.alert.push_ttl_sec },
          logger: logger(),
        }),
      );
      const deps: ConsumerLoopDeps<unknown> = {
        db: env.db,
        sqs: { receive: async () => [], delete: async () => undefined, changeVisibility: async () => undefined },
        queue: "EMERGENCY",
        handler: createHandlerRegistry({
          PUSH_SEND: createPushSendHandler({ db: env.db, dispatcher, logger: logger(), dispatchTimeoutSec: config.alert.fcm_timeout_sec, sendRetryCount: config.alert.send_retry_count }),
        }),
        logger: logger(),
        retryVisibilitySec: pushRetryVisibilitySec(config.alert),
      };
      const outcomes: string[] = [];
      for (let receiveCount = 1; receiveCount <= config.alert.send_retry_count; receiveCount += 1) {
        outcomes.push(await processQueueMessage(deps, { ...received(message), receiveCount }));
      }
      return outcomes;
    }

    it("대상자가 모두 푸시 토큰이 없으면 두 알림 모두 발송 실패(UNREGISTERED)로 DLQ에 가고, 마지막 실패가 119(모의)로 넘긴다. 운영 알림만 남고 멈추지 않는다 (부록 B 277번, #562)", async () => {
      const w = await world({ score: config.fall.high_score_threshold - 1 });
      const app = worker({ alert: NO_SYSTEM_CAP });
      await notEligible(w, app);
      expect(app.opsTransport.sent.filter((s) => s.includes("AUTO_CALL_NOT_ELIGIBLE"))).toHaveLength(1);
      expect(await callsOf(w.incidentId)).toHaveLength(0);

      const alerts = await alertsOf(w.incidentId);
      expect(alerts.map((n) => n.userId).sort()).toEqual([w.first, w.second].sort());
      const pushes = (await queued(w.incidentId, "PUSH_SEND")).map((p) => p.message).filter((m) => m.type === "PUSH_SEND" && alerts.some((n) => n.id === m.payload.notificationId));
      expect(pushes).toHaveLength(2);

      const fcmSent: FcmMessage[] = [];
      const dlqAlerts: string[] = [];
      const dlqDeps = {
        db: env.db,
        outbox: env.outbox,
        sqs: { delete: async () => undefined },
        alert: config.alert,
        logger: logger(),
        sendOpsAlert: async (input: { reason?: string | null }) => {
          dlqAlerts.push(input.reason ?? "");
          return { status: "SENT" as const, attempts: 1 };
        },
        report119: (outbox: typeof env.outbox, request: Parameters<typeof app.emergency.report>[1]) => app.emergency.report(outbox, request),
      };
      const outcomes = [];
      for (const push of pushes) {
        expect(await receiveUntilDlq(push, fcmSent)).toEqual(["FAILED", "FAILED", "FAILED"]);
        expect((await notesOf(w.incidentId)).find((n) => push.type === "PUSH_SEND" && n.id === push.payload.notificationId)).toMatchObject({ status: "FAILED", failReason: "UNREGISTERED" });
        outcomes.push(await processDlqMessage(dlqDeps, received(push)));
      }
      expect(fcmSent).toHaveLength(0);
      expect(outcomes).toEqual([
        { kind: "HANDLED", reason: "WAITING_OTHER_RECIPIENTS" },
        { kind: "HANDLED", reason: "ESCALATED_119" },
      ]);
      const calls = await callsOf(w.incidentId);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.trigger).toBe("PUSH_FAILED");
      expect((await incidentOf(w.incidentId)).status).toBe("ESCALATED_119");
      expect(app.mock119.sent).toHaveLength(1);
    });

    describe('늦게 처리한 "[위험 지속]" 알림 실패의 판정 순서 (#583, 부록 B 313번, F-ESC-08 3·4번)', () => {
      /** 이 사건의 "[위험 지속]" 알림 발송 메시지를 만든 지 `alert.stale_message_min` + 1분 지난 것으로 바꿔 돌려줍니다(DLQ에 늦게 닿은 모양). */
      async function staleDangerPushes(w: World) {
        const ids = new Set((await alertsOf(w.incidentId)).map((n) => n.id));
        const createdAt = new Date(Date.now() - (config.alert.stale_message_min * 60 + 60) * 1000).toISOString();
        const pushes = (await queued(w.incidentId, "PUSH_SEND"))
          .map((p) => p.message)
          .filter((m) => m.type === "PUSH_SEND" && ids.has(m.payload.notificationId))
          .map((m): QueueMessage => ({ ...m, createdAt }));
        expect(pushes).toHaveLength(2);
        return pushes;
      }
      const notificationIdOf = (m: QueueMessage) => (m.type === "PUSH_SEND" ? m.payload.notificationId : "");
      /** DLQ 처리기. `dlq-handler`의 `main.ts`처럼 접수 함수에 `onChanged`를 넘깁니다(#522). 운영 알림은 받아 둡니다. */
      function dlqOf(app: ReturnType<typeof worker>) {
        const alerts: OpsAlertInput[] = [];
        const deps = {
          db: env.db,
          outbox: env.outbox,
          sqs: { delete: async () => undefined },
          alert: config.alert,
          logger: logger(),
          sendOpsAlert: async (input: OpsAlertInput) => {
            alerts.push(input);
            return { status: "SENT" as const, attempts: 1 };
          },
          report119: (outbox: typeof env.outbox, request: Parameters<typeof app.emergency.report>[1], hooks?: Pick<Parameters<typeof app.emergency.report>[1], "onChanged">) =>
            app.emergency.report(outbox, { ...request, ...hooks }),
        };
        return { deps, alerts };
      }
      const outcomeOf = (o: Awaited<ReturnType<typeof processDlqMessage>>) => (o.kind === "HANDLED" ? o.reason : o.kind);
      const handledReasons = (alerts: OpsAlertInput[]) => alerts.filter((a) => a.kind === "DLQ_MESSAGE_HANDLED").map((a) => a.reason);
      const notResumedOf = async (w: World) => (await notesOf(w.incidentId)).filter((n) => n.type === "INCIDENT_NOT_RESUMED");
      const dlqResultOf = async (w: World, message: QueueMessage) => (await notesOf(w.incidentId)).find((n) => n.id === notificationIdOf(message))!;
      /** 사건을 감지된 지 `alert.resume_limit_hour` + 1분 지난 것으로 바꿉니다. */
      const ageOverResumeLimit = (w: World) =>
        env.db
          .update(incidents)
          .set({ detectedAt: new Date(Date.now() - (config.alert.resume_limit_hour * 3600 + 60) * 1000) })
          .where(eq(incidents.id, w.incidentId));
      /** 워커가 재시도를 다 써 알림을 `FAILED`로 남긴 모양(DLQ로 가기 직전). */
      const markFailed = (messages: QueueMessage[]) =>
        Promise.all(messages.map((m) => env.db.update(notifications).set({ status: "FAILED" }).where(eq(notifications.id, notificationIdOf(m)))));

      /** 보류를 거치지 않고 재확인이 "위험 지속인데 자동 신고 조건 미달"로 끝나 "[위험 지속]" 알림을 보낸 사건. 다음 동작이 비어 있습니다. */
      async function notEligibleWorld(app: ReturnType<typeof worker>) {
        const w = await world({ score: config.fall.high_score_threshold - 1 });
        await notEligible(w, app);
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null, timerDueAt: null, callHoldReason: null });
        return w;
      }

      it("마지막 \"[위험 지속]\" 알림 실패가 만든 지 stale_message_min + 1분 지나 처리되고 대상자 전원이 실패했으면 119(모의)로 넘어가 접수 기록(PUSH_FAILED)이 1건 생긴다. 아직 발송 중인 대상자가 있으면 WAITING_OTHER_RECIPIENTS로 두고 마지막 실패가 판정한다", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await notEligibleWorld(app);
        const [first, last] = await staleDangerPushes(w);
        const { deps, alerts } = dlqOf(app);

        // 첫 실패: 다른 대상자는 아직 발송 중(QUEUED)이라 119 없이 기다립니다.
        expect(outcomeOf(await processDlqMessage(deps, received(first!)))).toBe("WAITING_OTHER_RECIPIENTS");
        expect(await callsOf(w.incidentId)).toHaveLength(0);
        expect(await dlqResultOf(w, first!)).toMatchObject({ status: "FAILED", dlqResult: null });
        expect(await dlqResultOf(w, last!)).toMatchObject({ status: "QUEUED" });

        // 마지막 실패가 판정합니다. 전에는 늦은 메시지(STALE_HELD)로 끝나 다음 동작이 빈 사건이 멈췄습니다.
        expect(outcomeOf(await processDlqMessage(deps, received(last!)))).toBe("ESCALATED_119");
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
        expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
        expect(app.mock119.sent).toHaveLength(1);
        expect(await dlqResultOf(w, last!)).toMatchObject({ status: "FAILED", dlqResult: "ADVANCED" });
        expect(alerts.map((a) => a.reason)).toEqual(expect.arrayContaining(["WAITING_OTHER_RECIPIENTS", "ESCALATED_119"]));
        expect(await notResumedOf(w)).toHaveLength(0);
      });

      it("늦은 \"[위험 지속]\" 알림 실패라도 다른 대상자가 받았으면 119가 없고 STALE_HELD로 남는다", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await notEligibleWorld(app);
        const [first, last] = await staleDangerPushes(w);
        await env.db.update(notifications).set({ status: "SENT" }).where(eq(notifications.id, notificationIdOf(first!)));
        const { deps, alerts } = dlqOf(app);
        expect(outcomeOf(await processDlqMessage(deps, received(last!)))).toBe("STALE_HELD");
        expect(await callsOf(w.incidentId)).toHaveLength(0);
        expect(app.mock119.sent).toHaveLength(0);
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null });
        expect(await dlqResultOf(w, last!)).toMatchObject({ status: "FAILED", dlqResult: "STALE_HELD" });
        expect(handledReasons(alerts)).toEqual(["STALE_HELD"]);
      });

      it("감지된 지 resume_limit_hour를 넘긴 사건은 대상자 전원이 실패해도 119 없이 1·2차 담당자에게 INCIDENT_NOT_RESUMED, 운영에 INCIDENT_STALE_24H를 한 번 보내고, DLQ 운영 알림은 그대로 보낸다 (F-ESC-08 4번)", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await notEligibleWorld(app);
        const pushes = await staleDangerPushes(w);
        await ageOverResumeLimit(w);
        const { deps, alerts } = dlqOf(app);
        const outcomes = [];
        for (const message of pushes) {
          outcomes.push(outcomeOf(await processDlqMessage(deps, received(message))));
        }
        expect(outcomes).toEqual(["WAITING_OTHER_RECIPIENTS", "STALE_HELD"]);
        expect(await callsOf(w.incidentId)).toHaveLength(0);
        expect(app.mock119.sent).toHaveLength(0);
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null, timerDueAt: null });
        expect((await notResumedOf(w)).map((n) => n.userId).sort()).toEqual([w.first, w.second].sort());
        expect(alerts.filter((a) => a.kind === "INCIDENT_STALE_24H")).toEqual([expect.objectContaining({ subjectId: w.incidentId, stage: 2 })]);
        expect(handledReasons(alerts)).toEqual(["WAITING_OTHER_RECIPIENTS", "STALE_HELD"]);
        expect(await dlqResultOf(w, pushes[1]!)).toMatchObject({ status: "FAILED", dlqResult: "STALE_HELD" });

        // 같은 메시지가 다시 와도(지우기 실패 등) 알림이 늘지 않습니다.
        expect(outcomeOf(await processDlqMessage(deps, received(pushes[1]!)))).toBe("DUPLICATE");
        expect(await notResumedOf(w)).toHaveLength(2);
        expect(alerts.filter((a) => a.kind === "INCIDENT_STALE_24H")).toHaveLength(1);
      });

      it("감지된 지 resume_limit_hour를 넘긴 사건이라도 다른 대상자가 받았으면 F-ESC-08 4번 알림이 없고 STALE_HELD로 남는다(DLQ 운영 알림은 보냄)", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await notEligibleWorld(app);
        const [first, last] = await staleDangerPushes(w);
        await env.db.update(notifications).set({ status: "SENT" }).where(eq(notifications.id, notificationIdOf(first!)));
        await ageOverResumeLimit(w);
        const { deps, alerts } = dlqOf(app);
        expect(outcomeOf(await processDlqMessage(deps, received(last!)))).toBe("STALE_HELD");
        expect(await callsOf(w.incidentId)).toHaveLength(0);
        expect(await notResumedOf(w)).toHaveLength(0);
        expect(alerts.filter((a) => a.kind === "INCIDENT_STALE_24H")).toHaveLength(0);
        expect(handledReasons(alerts)).toEqual(["STALE_HELD"]);
      });

      it("그 사이 조치로 닫힌 사건(다음 동작이 비어 있지 않은 사건 포함)의 늦은 \"[위험 지속]\" 알림 전원 실패는 119도 F-ESC-08 4번 알림도 없이 STALE_HELD로 남는다", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await notEligibleWorld(app);
        const pushes = await staleDangerPushes(w);
        await markFailed(pushes);
        await actOnSite(w.incidentId);
        await ageOverResumeLimit(w);
        const { deps } = dlqOf(app);
        expect(outcomeOf(await processDlqMessage(deps, received(pushes[1]!)))).toBe("STALE_HELD");
        expect(await callsOf(w.incidentId)).toHaveLength(0);
        expect(await notResumedOf(w)).toHaveLength(0);
        expect((await incidentOf(w.incidentId)).status).toBe("RESOLVED");

        // 다음 동작이 있는 사건(새 재확인 중 등)은 주기 점검이 이어 가므로 이 예외를 쓰지 않습니다.
        const w2 = await notEligibleWorld(app);
        const pushes2 = await staleDangerPushes(w2);
        await markFailed(pushes2);
        await env.db.update(incidents).set({ timerPhase: "RECHECK", timerDueAt: new Date(Date.now() + 30_000) }).where(eq(incidents.id, w2.incidentId));
        expect(outcomeOf(await processDlqMessage(dlqOf(app).deps, received(pushes2[1]!)))).toBe("STALE_HELD");
        expect(await callsOf(w2.incidentId)).toHaveLength(0);
      });

      it("마지막 늦은 \"[위험 지속]\" 알림 실패를 DLQ 처리기 2대가 동시에 처리해도 119 접수 기록은 1건이다", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await notEligibleWorld(app);
        const [first, last] = await staleDangerPushes(w);
        expect(outcomeOf(await processDlqMessage(dlqOf(app).deps, received(first!)))).toBe("WAITING_OTHER_RECIPIENTS");
        const [a, b] = await Promise.all([processDlqMessage(dlqOf(app).deps, received(last!)), processDlqMessage(dlqOf(app).deps, received(last!))]);
        expect([outcomeOf(a), outcomeOf(b)].sort()).toEqual(["DUPLICATE", "ESCALATED_119"]);
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
        expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
        expect(app.mock119.sent).toHaveLength(1);
      });

      it("늦은 \"[위험 지속]\" 알림 두 건(워커가 둘 다 FAILED로 남김)을 DLQ 처리기 2대가 동시에 처리해도 119 접수 기록은 1건이다", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await notEligibleWorld(app);
        const pushes = await staleDangerPushes(w);
        await markFailed(pushes);
        const outcomes = await Promise.all(pushes.map((p) => processDlqMessage(dlqOf(app).deps, received(p))));
        expect(outcomes.map(outcomeOf).filter((r) => r === "ESCALATED_119")).toHaveLength(1);
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
        expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
        expect(app.mock119.sent).toHaveLength(1);
      });

      it("감지 24시간이 넘은 사건의 늦은 \"[위험 지속]\" 알림 두 건을 DLQ 처리기 2대가 동시에 처리해도 119가 없고 F-ESC-08 4번 알림은 한 번이다", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await notEligibleWorld(app);
        const pushes = await staleDangerPushes(w);
        await markFailed(pushes);
        await ageOverResumeLimit(w);
        const one = dlqOf(app);
        const two = dlqOf(app);
        const outcomes = await Promise.all([
          processDlqMessage(one.deps, received(pushes[0]!)),
          processDlqMessage(two.deps, received(pushes[1]!)),
          processDlqMessage(two.deps, received(pushes[1]!)),
        ]);
        expect(outcomes.map(outcomeOf).sort()).toEqual(["DUPLICATE", "STALE_HELD", "STALE_HELD"]);
        expect(await callsOf(w.incidentId)).toHaveLength(0);
        expect(await notResumedOf(w)).toHaveLength(2);
        expect([...one.alerts, ...two.alerts].filter((a) => a.kind === "INCIDENT_STALE_24H")).toHaveLength(1);
        expect(handledReasons([...one.alerts, ...two.alerts])).toEqual(["STALE_HELD", "STALE_HELD"]);
      });
    });

    describe('늦지 않은 "[위험 지속]" 알림 전원 실패의 적용 범위 (#589, 부록 B 314번, F-ESC-04 표)', () => {
      const HOLD_TITLE = "119 신고 보류";
      const notificationIdOf = (m: QueueMessage) => (m.type === "PUSH_SEND" ? m.payload.notificationId : "");
      const outcomeOf = (o: Awaited<ReturnType<typeof processDlqMessage>>) => (o.kind === "HANDLED" ? o.reason : o.kind);
      /** DLQ 처리기. `dlq-handler`의 `main.ts`처럼 접수 함수에 `onChanged`를 넘깁니다(#522). */
      const dlqOf = (app: ReturnType<typeof worker>) => ({
        db: env.db,
        outbox: env.outbox,
        sqs: { delete: async () => undefined },
        alert: config.alert,
        logger: logger(),
        sendOpsAlert: async () => ({ status: "SENT" as const, attempts: 1 }),
        report119: (outbox: typeof env.outbox, request: Parameters<typeof app.emergency.report>[1], hooks?: Pick<Parameters<typeof app.emergency.report>[1], "onChanged">) =>
          app.emergency.report(outbox, { ...request, ...hooks }),
      });
      /** 제목에 `title`이 든 이 사건 알림의 발송 메시지(만든 지 얼마 안 됨: 늦은 메시지가 아님) */
      const pushesOf = async (incidentId: string, title: string) => {
        const ids = new Set((await notesOf(incidentId)).filter((n) => n.title.includes(title)).map((n) => n.id));
        return (await queued(incidentId, "PUSH_SEND")).map((p) => p.message).filter((m) => m.type === "PUSH_SEND" && ids.has(m.payload.notificationId));
      };
      const dangerPushes = async (w: World) => {
        const pushes = await pushesOf(w.incidentId, TITLE);
        expect(pushes).toHaveLength(2);
        return pushes;
      };
      /** 워커가 재시도를 다 써 알림을 `FAILED`로 남긴 모양(DLQ로 가기 직전). */
      const markFailed = (messages: QueueMessage[]) =>
        Promise.all(messages.map((m) => env.db.update(notifications).set({ status: "FAILED" }).where(eq(notifications.id, notificationIdOf(m)))));
      const notEligibleOps = (app: ReturnType<typeof worker>) => app.opsTransport.sent.filter((s) => s.includes("AUTO_CALL_NOT_ELIGIBLE"));

      /** 재확인이 "위험 지속인데 자동 신고 조건 미달"로 끝나 "[위험 지속]" 알림을 보낸 사건(다음 동작 비어 있음). */
      async function notEligibleWorld(app: ReturnType<typeof worker>, options: { verification?: "OK" | "MISMATCH" } = {}) {
        const w = await world({ score: config.fall.high_score_threshold - 1, ...options });
        await notEligible(w, app);
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null, timerDueAt: null });
        return w;
      }

      /**
       * "[위험 지속]" 알림을 보낸 뒤 다른 2차 담당자 발송 실패(DLQ 처리기와 같은 호출)가 점수 불일치로 119 보류에 넣고,
       * 보류 5분이 끝나 재확인이 진행 중(`RECHECK`, 마감이 남음)인 사건입니다. 다음 동작이 있는 사건이 실제로 생기는 길입니다.
       */
      async function recheckingAfterHold(app: ReturnType<typeof worker>, options: { holdAlerts: "RECEIVED" | "FAILED" }) {
        const w = await notEligibleWorld(app, { verification: "MISMATCH" });
        expect(await app.emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "PUSH_FAILED", isRejectedInCallHold: true })).toMatchObject({ kind: "NO_CHANGE", reason: "HELD" });
        expect(await incidentOf(w.incidentId)).toMatchObject({ timerPhase: "CALL_HOLD", callHoldReason: "MISMATCH" });
        const holdPushes = await pushesOf(w.incidentId, HOLD_TITLE);
        expect(holdPushes).toHaveLength(2);
        if (options.holdAlerts === "RECEIVED") {
          await env.db.update(notifications).set({ status: "SENT" }).where(eq(notifications.id, notificationIdOf(holdPushes[0]!)));
        } else {
          for (const push of holdPushes) {
            expect(outcomeOf(await processDlqMessage(dlqOf(app), received(push)))).toBe("CALL_HELD");
          }
        }
        const due = (await incidentOf(w.incidentId)).timerDueAt!.toISOString();
        const holdTimer = (await timers(w.incidentId, "CALL_HOLD")).find((t) => t.message.type === "ESCALATION_TIMER" && t.message.payload.dueAt === due)!;
        expect(await app.process(holdTimer.message)).toBe("PROCESSED");
        await tick();
        const rechecking = await incidentOf(w.incidentId);
        expect(rechecking).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "RECHECK", recheckResult: null });
        expect(rechecking.timerDueAt!.getTime()).toBeGreaterThan(Date.now());
        return { w, rechecking };
      }

      it('다음 동작이 RECHECK(마감이 남음)인 2차 진행 중 사건에서 "[위험 지속]" 알림이 늦지 않게 전원 실패해도 119 접수 기록이 없고(ALREADY_ADVANCED) 재확인이 그대로 이어진다', async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const { w, rechecking } = await recheckingAfterHold(app, { holdAlerts: "RECEIVED" });
        const pushes = await dangerPushes(w);

        // 전에는 마지막 실패가 진행 중인 재확인을 건너뛰고 119(PUSH_FAILED)로 넘겼습니다.
        const outcomes = [];
        for (const push of pushes) {
          outcomes.push(outcomeOf(await processDlqMessage(dlqOf(app), received(push))));
        }
        expect(outcomes).toEqual(["WAITING_OTHER_RECIPIENTS", "ALREADY_ADVANCED"]);
        expect(await callsOf(w.incidentId)).toHaveLength(0);
        expect(app.mock119.sent).toHaveLength(0);
        for (const push of pushes) {
          expect((await notesOf(w.incidentId)).find((n) => n.id === notificationIdOf(push))).toMatchObject({ status: "FAILED" });
        }
        expect((await notesOf(w.incidentId)).find((n) => n.id === notificationIdOf(pushes[1]!))).toMatchObject({ dlqResult: "ALREADY_ADVANCED" });
        // 사건은 재확인 중 그대로입니다(요청 번호·마감이 바뀌지 않음).
        expect(await incidentOf(w.incidentId)).toMatchObject({
          status: "NOTIFYING_2ND",
          timerPhase: "RECHECK",
          timerDueAt: rechecking.timerDueAt,
          recheckRequestId: rechecking.recheckRequestId,
          recheckResult: null,
        });

        // 재확인이 지금 규칙대로 이어집니다: 회복이면 119 없이 회복 확인 대기입니다.
        await frames(w, 0, "SIT_OR_STAND");
        expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "RECOVERY_PENDING" });
        expect(await callsOf(w.incidentId)).toHaveLength(0);
      });

      it('할 일 6 순서: 범위 밖이라 119가 없던 사건의 재확인이 다시 조건 미달이면, 보류 알림을 받은 사람이 있을 때 119 없이 다음 동작이 비고 "[위험 지속]" 알림은 다시 가지 않는다', async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const { w } = await recheckingAfterHold(app, { holdAlerts: "RECEIVED" });
        const pushes = await dangerPushes(w);
        await markFailed(pushes);
        for (const push of pushes) {
          await processDlqMessage(dlqOf(app), received(push));
        }
        expect(await callsOf(w.incidentId)).toHaveLength(0);

        await frames(w, 0, "LYING");
        expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
        await tick();
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", recheckResult: "DANGER_PERSISTS", timerPhase: null, timerDueAt: null });
        expect(await callsOf(w.incidentId)).toHaveLength(0);
        // 사람마다 한 번이라 "[위험 지속]" 알림은 늘지 않고(앞의 두 건뿐), 운영 알림도 사건당 한 번 그대로입니다.
        expect(await alertsOf(w.incidentId)).toHaveLength(2);
        expect(notEligibleOps(app)).toHaveLength(1);
        // 담당자 가운데 보류 알림을 받은 사람이 있어 사건을 아는 사람이 있습니다(검토 세션이 본 길).
        expect((await notesOf(w.incidentId)).filter((n) => n.title.includes(HOLD_TITLE) && n.status === "SENT")).toHaveLength(1);
      });

      it("할 일 6 순서: 보류 알림까지 모두 실패한 사건은 이어 간 재확인이 조건 미달이어도 부록 B 307번으로 119(PUSH_FAILED)가 1건이다", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const { w } = await recheckingAfterHold(app, { holdAlerts: "FAILED" });
        const pushes = await dangerPushes(w);
        await markFailed(pushes);
        for (const push of pushes) {
          expect(outcomeOf(await processDlqMessage(dlqOf(app), received(push)))).toBe("ALREADY_ADVANCED");
        }
        expect(await callsOf(w.incidentId)).toHaveLength(0);

        await frames(w, 0, "LYING");
        expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
        await tick();
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
        expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
        expect(app.mock119.sent).toHaveLength(1);
      });

      describe('119 보류를 거치지 않은 사건의 재확인 조건 미달과 앞선 "[위험 지속]" 알림 전원 실패 (#594, 부록 B 316번, F-ESC-03 4번)', () => {
        const staleOps = (app: ReturnType<typeof worker>) => app.opsTransport.sent.filter((s) => s.includes("INCIDENT_STALE_24H"));
        const notResumedOf = async (w: World) => (await notesOf(w.incidentId)).filter((n) => n.type === "INCIDENT_NOT_RESUMED");
        const lastRecheckDetail = async (w: World) =>
          (await eventsOf(w.incidentId)).filter((e) => e.kind === "RECHECK").at(-1)!.detail as Record<string, unknown>;
        /** 사건을 감지된 지 `alert.resume_limit_hour` + 1분 지난 것으로 바꿉니다. */
        const ageOverResumeLimit = (w: World) =>
          env.db
            .update(incidents)
            .set({ detectedAt: new Date(Date.now() - (config.alert.resume_limit_hour * 3600 + 60) * 1000) })
            .where(eq(incidents.id, w.incidentId));

        /**
         * 재확인이 조건 미달로 끝나 "[위험 지속]" 알림을 보낸 뒤, 다른 2차 담당자 발송 실패(DLQ 처리기와 같은 호출)가 시스템 전체 상한에 걸려
         * 미뤄진(`CAP_DEFERRED`, 보류를 거치지 않음) 사건입니다. "[위험 지속]" 알림의 발송 메시지 두 건(아직 `QUEUED`)을 함께 돌려줍니다.
         */
        async function capDeferredWorld(app: ReturnType<typeof worker>) {
          // 다른 시험의 접수 기록을 10분 밖으로 옮기고 다른 대상자의 자동 신고를 상한만큼 둡니다(시험 DB에서만).
          await env.db.execute(sql`UPDATE emergency_calls SET created_at = created_at - interval '11 minutes'`);
          const others = await world();
          await seedCalls(others.recipientId, config.alert.system_call_max_count);
          const w = await notEligibleWorld(app);
          await app.emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "PUSH_FAILED", isRejectedInCallHold: true });
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "CAP_DEFERRED", callHoldReason: null });
          return { w, pushes: await dangerPushes(w) };
        }

        /** 상한이 풀린 뒤 주기 점검이 미룬 사건을 재확인부터 다시 합니다(재확인 중, `RECHECK`). 누운 좌표를 넣어 두고 재확인 타이머를 돌려줍니다. */
        async function rerunAfterCap(app: ReturnType<typeof worker>, w: World) {
          await env.db.execute(sql`UPDATE emergency_calls SET created_at = created_at - interval '11 minutes'`);
          const result = await env.outbox.transaction((ctx) => runEscalationPhase(ctx, app.registry, { incidentId: w.incidentId }));
          expect(result).toMatchObject({ kind: "ADVANCED", phase: "CAP_DEFERRED" });
          if (result.kind === "ADVANCED") {
            await result.afterCommit?.();
          }
          await tick();
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "RECHECK", recheckResult: null });
          await frames(w, 0, "LYING");
          return lastTimer(w.incidentId, "RECHECK");
        }

        it("시스템 전체 상한으로 미룬 사건에서 \"[위험 지속]\" 알림이 모두 실패한 뒤 상한이 풀려 재확인이 다시 조건 미달이면 119(모의)로 넘어가 접수 기록(PUSH_FAILED)이 1건 생긴다. \"[위험 지속]\" 알림과 운영 알림은 다시 보내지 않는다", async () => {
          const app = worker();
          const { w, pushes } = await capDeferredWorld(app);
          await markFailed(pushes);
          for (const push of pushes) {
            // 범위 밖(다음 동작 `CAP_DEFERRED`)이라 DLQ 처리기는 119로 넘기지 않습니다(부록 B 314번 그대로).
            expect(outcomeOf(await processDlqMessage(dlqOf(app), received(push)))).toBe("ALREADY_ADVANCED");
          }
          expect(await callsOf(w.incidentId)).toHaveLength(0);

          // 전에는 여기서 119도 새 알림도 없이 다음 동작이 비어 담당자 모르게 멈췄습니다(PR #592 검토).
          expect(await app.process(await rerunAfterCap(app, w))).toBe("PROCESSED");
          await tick();
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119", recheckResult: "DANGER_PERSISTS" });
          expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
          expect(app.mock119.sent).toHaveLength(1);
          expect(await alertsOf(w.incidentId)).toHaveLength(2);
          expect(notEligibleOps(app)).toHaveLength(1);
          expect(await lastRecheckDetail(w)).toMatchObject({ result: "DANGER_PERSISTS", isAutoCallEligible: false, isDangerAlertsUnreached: true });
          expect(await notResumedOf(w)).toHaveLength(0);
        });

        it("앞선 \"[위험 지속]\" 알림을 한 사람이라도 받았으면 다시 한 재확인이 조건 미달이어도 119가 없고 지금 그대로(다음 동작 비움, 새 알림 없음)다", async () => {
          const app = worker();
          const { w, pushes } = await capDeferredWorld(app);
          await markFailed([pushes[0]!]);
          await env.db.update(notifications).set({ status: "SENT" }).where(eq(notifications.id, notificationIdOf(pushes[1]!)));
          expect(outcomeOf(await processDlqMessage(dlqOf(app), received(pushes[0]!)))).toBe("OTHER_RECIPIENT_RECEIVED");

          expect(await app.process(await rerunAfterCap(app, w))).toBe("PROCESSED");
          await tick();
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", recheckResult: "DANGER_PERSISTS", timerPhase: null, timerDueAt: null });
          expect(await callsOf(w.incidentId)).toHaveLength(0);
          expect(app.mock119.sent).toHaveLength(0);
          expect(await alertsOf(w.incidentId)).toHaveLength(2);
          expect(notEligibleOps(app)).toHaveLength(1);
          expect(await lastRecheckDetail(w)).not.toHaveProperty("isDangerAlertsUnreached");
        });

        it("앞선 \"[위험 지속]\" 알림이 아직 발송 중(재시도 중)이면 재확인 때는 119가 없고 지금 그대로이며, 그 알림의 마지막 실패를 DLQ 처리기가 처리하면 부록 B 277번으로 119가 1건이다", async () => {
          const app = worker();
          const { w, pushes } = await capDeferredWorld(app);
          await markFailed([pushes[0]!]);
          expect(outcomeOf(await processDlqMessage(dlqOf(app), received(pushes[0]!)))).toBe("WAITING_OTHER_RECIPIENTS");

          expect(await app.process(await rerunAfterCap(app, w))).toBe("PROCESSED");
          await tick();
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", recheckResult: "DANGER_PERSISTS", timerPhase: null, timerDueAt: null });
          expect(await callsOf(w.incidentId)).toHaveLength(0);

          // 담당자 모르게 멈추지 않습니다: 다음 동작이 비어 범위 안이 된 사건에서 마지막 실패가 119로 넘깁니다.
          expect(outcomeOf(await processDlqMessage(dlqOf(app), received(pushes[1]!)))).toBe("ESCALATED_119");
          expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
          expect(app.mock119.sent).toHaveLength(1);
        });

        it("감지된 지 resume_limit_hour를 넘긴 사건은 앞선 알림이 모두 실패해도 119 없이 1·2차 담당자에게 INCIDENT_NOT_RESUMED, 운영에 INCIDENT_STALE_24H를 한 번 보낸다. 재확인이 다시 돌아도 늘지 않는다 (F-ESC-08 4번)", async () => {
          const app = worker();
          const { w, pushes } = await capDeferredWorld(app);
          await markFailed(pushes);
          for (const push of pushes) {
            await processDlqMessage(dlqOf(app), received(push));
          }
          const timer = await rerunAfterCap(app, w);
          await ageOverResumeLimit(w);
          expect(await app.process(timer)).toBe("PROCESSED");
          await tick();
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", recheckResult: "DANGER_PERSISTS", timerPhase: null, timerDueAt: null });
          expect(await callsOf(w.incidentId)).toHaveLength(0);
          expect(app.mock119.sent).toHaveLength(0);
          expect((await notResumedOf(w)).map((n) => n.userId).sort()).toEqual([w.first, w.second].sort());
          expect(staleOps(app)).toHaveLength(1);
          expect(await alertsOf(w.incidentId)).toHaveLength(2);
          expect(notEligibleOps(app)).toHaveLength(1);

          // 같은 사건의 재확인이 다시 조건 미달로 끝나도(손으로 다시 시작한 모양) F-ESC-08 4번 알림은 사건마다 한 번입니다.
          await env.outbox.transaction(async (ctx) => {
            const [locked] = await ctx.tx.select().from(incidents).where(eq(incidents.id, w.incidentId)).for("update");
            expect(await beginRecheck(ctx, { alert: config.alert, requester: app.requester }, locked!, new Date(), { condition: eq(incidents.status, "NOTIFYING_2ND"), isRetry: false })).not.toBeNull();
          });
          await frames(w, 0, "LYING");
          expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
          await tick();
          expect(await callsOf(w.incidentId)).toHaveLength(0);
          expect(await notResumedOf(w)).toHaveLength(2);
          expect(staleOps(app)).toHaveLength(1);
        });

        it("감지된 지 resume_limit_hour를 넘긴 사건이라도 앞선 알림을 누가 받았으면 F-ESC-08 4번 알림 없이 지금 그대로다", async () => {
          const app = worker();
          const { w, pushes } = await capDeferredWorld(app);
          await env.db.update(notifications).set({ status: "SENT" }).where(eq(notifications.id, notificationIdOf(pushes[0]!)));
          await markFailed([pushes[1]!]);
          const timer = await rerunAfterCap(app, w);
          await ageOverResumeLimit(w);
          expect(await app.process(timer)).toBe("PROCESSED");
          await tick();
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", recheckResult: "DANGER_PERSISTS", timerPhase: null, timerDueAt: null });
          expect(await callsOf(w.incidentId)).toHaveLength(0);
          expect(await notResumedOf(w)).toHaveLength(0);
          expect(staleOps(app)).toHaveLength(0);
        });

        it("재확인 처리기와 DLQ 처리기가 겹쳐도 119 접수는 1건이다: DLQ가 먼저(범위 밖이라 넘기지 않음) → 재확인, 재확인이 먼저(발송 중이라 넘기지 않음) → DLQ, 동시", async () => {
          const app = worker();

          // DLQ가 먼저: 마지막 실패는 재확인 중이라 범위 밖(ALREADY_ADVANCED), 이어 재확인이 조건 미달이면 316번으로 119
          const dlqFirst = await capDeferredWorld(app);
          await markFailed([dlqFirst.pushes[0]!]);
          await processDlqMessage(dlqOf(app), received(dlqFirst.pushes[0]!));
          const dlqFirstTimer = await rerunAfterCap(app, dlqFirst.w);
          expect(outcomeOf(await processDlqMessage(dlqOf(app), received(dlqFirst.pushes[1]!)))).toBe("ALREADY_ADVANCED");
          expect(await app.process(dlqFirstTimer)).toBe("PROCESSED");
          await tick();
          expect((await callsOf(dlqFirst.w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);

          // 재확인이 먼저: 마지막 알림이 아직 발송 중이라 119 없이 다음 동작이 비고, 이어 DLQ가 277번으로 119
          const recheckFirst = await capDeferredWorld(app);
          await markFailed([recheckFirst.pushes[0]!]);
          await processDlqMessage(dlqOf(app), received(recheckFirst.pushes[0]!));
          expect(await app.process(await rerunAfterCap(app, recheckFirst.w))).toBe("PROCESSED");
          await tick();
          expect(await callsOf(recheckFirst.w.incidentId)).toHaveLength(0);
          expect(outcomeOf(await processDlqMessage(dlqOf(app), received(recheckFirst.pushes[1]!)))).toBe("ESCALATED_119");
          expect((await callsOf(recheckFirst.w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);

          // 동시: 사건 행 잠금으로 차례가 정해져 어느 쪽이 먼저든 1건입니다(마지막 알림을 워커가 FAILED로 남긴 모양과 아직 QUEUED인 모양 둘 다).
          for (const isMarked of [true, false]) {
            const both = await capDeferredWorld(app);
            await markFailed(isMarked ? both.pushes : [both.pushes[0]!]);
            await processDlqMessage(dlqOf(app), received(both.pushes[0]!));
            const timer = await rerunAfterCap(app, both.w);
            await Promise.all([app.process(timer), processDlqMessage(dlqOf(app), received(both.pushes[1]!)), processDlqMessage(dlqOf(app), received(both.pushes[1]!))]);
            await tick();
            expect((await callsOf(both.w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
            expect(await incidentOf(both.w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
          }
          expect(app.mock119.sent).toHaveLength(4);
        });

        it("보류를 거친 사건은 316번을 적용하지 않고 307번이 정한다: 보류 알림을 받은 사람이 있으면 앞선 \"[위험 지속]\" 알림이 모두 실패해도 119가 없다", async () => {
          const app = worker({ alert: NO_SYSTEM_CAP });
          const { w } = await recheckingAfterHold(app, { holdAlerts: "RECEIVED" });
          await markFailed(await dangerPushes(w));
          await frames(w, 0, "LYING");
          expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
          await tick();
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null });
          expect(await callsOf(w.incidentId)).toHaveLength(0);
          expect(await lastRecheckDetail(w)).not.toHaveProperty("isDangerAlertsUnreached");
        });
      });

      it('다음 동작이 비어 있는 2차 진행 중 사건은 지금처럼 발송 중인 대상자가 있으면 WAITING_OTHER_RECIPIENTS, 누가 받았으면 0건, 전원 실패면 119 1건이다', async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });

        const received1 = await notEligibleWorld(app);
        const [mine1, theirs1] = await dangerPushes(received1);
        await env.db.update(notifications).set({ status: "SENT" }).where(eq(notifications.id, notificationIdOf(theirs1!)));
        expect(outcomeOf(await processDlqMessage(dlqOf(app), received(mine1!)))).toBe("OTHER_RECIPIENT_RECEIVED");
        expect(await callsOf(received1.incidentId)).toHaveLength(0);
        expect(await incidentOf(received1.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null });

        const failed = await notEligibleWorld(app);
        const [first, last] = await dangerPushes(failed);
        expect(outcomeOf(await processDlqMessage(dlqOf(app), received(first!)))).toBe("WAITING_OTHER_RECIPIENTS");
        expect(await callsOf(failed.incidentId)).toHaveLength(0);
        expect(outcomeOf(await processDlqMessage(dlqOf(app), received(last!)))).toBe("ESCALATED_119");
        expect(await incidentOf(failed.incidentId)).toMatchObject({ status: "ESCALATED_119" });
        expect((await callsOf(failed.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
      });

      it('마지막 "[위험 지속]" 알림 실패 두 건을 DLQ 처리기 2대가 동시에 처리하면, 범위 안 사건은 119 접수가 1건이고 범위 밖(재확인 중) 사건은 0건이다', async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });

        const inScope = await notEligibleWorld(app);
        const inPushes = await dangerPushes(inScope);
        await markFailed(inPushes);
        const inOutcomes = await Promise.all([...inPushes, inPushes[1]!].map((p) => processDlqMessage(dlqOf(app), received(p))));
        expect(inOutcomes.map(outcomeOf).filter((r) => r === "ESCALATED_119")).toHaveLength(1);
        expect((await callsOf(inScope.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);

        const { w: outOfScope } = await recheckingAfterHold(app, { holdAlerts: "RECEIVED" });
        const outPushes = await dangerPushes(outOfScope);
        await markFailed(outPushes);
        const outOutcomes = await Promise.all([...outPushes, outPushes[1]!].map((p) => processDlqMessage(dlqOf(app), received(p))));
        expect(outOutcomes.map(outcomeOf).filter((r) => r === "ESCALATED_119")).toHaveLength(0);
        expect(await callsOf(outOfScope.incidentId)).toHaveLength(0);
        expect(await incidentOf(outOfScope.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "RECHECK" });
        expect(app.mock119.sent).toHaveLength(1);
      });
    });
  });

  describe("119 보류 (할 일 4·5, 완료 조건 4)", () => {
    /** 위험 지속 → 보류 → 5분 → 재확인 → 위험 지속 → 119 */
    async function holdThen119(w: World, app: ReturnType<typeof worker>) {
      await startRecheck(w, app);
      await frames(w, 0, "LYING");
      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      const held = await incidentOf(w.incidentId);
      expect(held).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "CALL_HOLD", recheckResult: "DANGER_PERSISTS" });
      expect(held.timerDueAt!.getTime() - Date.now()).toBeGreaterThan((config.alert.call_hold_wait_min * 60 - 10) * 1000);
      expect(await callsOf(w.incidentId)).toHaveLength(0);
      expect(app.mock119.sent).toHaveLength(0);

      // 1·2차 동시 긴급 알림: `INCIDENT_STEP`, `step` 2, 119 보류 문구. 보호자에게는 가지 않습니다.
      const holds = (await notesOf(w.incidentId)).filter((n) => n.title.includes("119 신고 보류"));
      expect(holds.map((n) => [n.userId, n.type, n.step, n.channel]).sort()).toEqual(
        [
          [w.first, "INCIDENT_STEP", 2, "EMERGENCY"],
          [w.second, "INCIDENT_STEP", 2, "EMERGENCY"],
        ].sort(),
      );
      expect(holds[0]!.body).toContain(`${config.alert.call_hold_wait_min}분 안에`);
      // 1차 담당자 앞의 `step` 2 알림도 "이전 담당자 앞"으로 버려지지 않고 발송됩니다(체인 단계 발송 확인, #103 할 일 8).
      const guard = createChainStepGuard(env.db);
      const holdPushes = (await queued(w.incidentId, "PUSH_SEND")).filter((p) => p.message.type === "PUSH_SEND" && holds.some((h) => h.id === p.message.payload.notificationId));
      expect(holdPushes).toHaveLength(2);
      for (const push of holdPushes) {
        expect(await guard(push.message)).toBe(true);
      }
      // 운영 알림(#80) 한 번
      expect(app.opsTransport.sent.filter((t) => t.includes("CALL_HOLD_ENTERED"))).toHaveLength(1);
      // 5분 타이머
      const [holdTimer] = await timers(w.incidentId, "CALL_HOLD");
      expect(holdTimer).toMatchObject({ delaySec: config.alert.call_hold_wait_min * 60 });

      // 5분 뒤에도 조치가 없음 → 재확인을 한 번 더
      expect(await app.process(holdTimer!.message)).toBe("PROCESSED");
      await tick();
      const rechecking = await incidentOf(w.incidentId);
      expect(rechecking).toMatchObject({ timerPhase: "RECHECK", recheckResult: null });
      expect(rechecking.recheckRequestId).not.toBe(held.recheckRequestId);
      expect(commands()).toHaveLength(2);

      await frames(w, 0, "LYING");
      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      const done = await incidentOf(w.incidentId);
      expect(done).toMatchObject({ status: "ESCALATED_119" });
      expect(await callsOf(w.incidentId)).toHaveLength(1);
      expect(app.mock119.sent).toHaveLength(1);
      // 다시 보류하지 않습니다(보류 알림은 사람마다 한 번).
      expect((await notesOf(w.incidentId)).filter((n) => n.title.includes("119 신고 보류"))).toHaveLength(2);
      return done;
    }

    it("하루 상한(5건)에 닿은 대상자의 사건은 119 보류(1·2차 동시 알림, 5분, 재확인)를 거쳐 위험 지속이면 119가 나가고, call_hold_reason은 DAILY_CAP이다", async () => {
      const w = await world();
      await seedCalls(w.recipientId, config.alert.emergency_call_max_per_day);
      const app = worker({ alert: NO_SYSTEM_CAP });
      const done = await holdThen119(w, app);
      expect(done.callHoldReason).toBe("DAILY_CAP");
      const holdDetail = (await eventsOf(w.incidentId)).find((e) => e.kind === "CALL_HOLD")?.detail;
      expect(holdDetail).toMatchObject({ reason: "DAILY_CAP", reasons: ["DAILY_CAP"] });
      expect(holdDetail).not.toHaveProperty("mismatchReasons"); // 점수 불일치가 아니면 칸이 없음(#406)
    });

    it("MISMATCH 사건도 바로 보내지 않고 119 보류를 거쳐 위험 지속이면 119가 나가고, call_hold_reason은 MISMATCH다", async () => {
      const w = await world({ verification: "MISMATCH" });
      const app = worker({ alert: NO_SYSTEM_CAP });
      const done = await holdThen119(w, app);
      expect(done.callHoldReason).toBe("MISMATCH");
    });

    it("서버 현재 설정 버전과 다른 기기의 MISMATCH 사건도 똑같이 보류되고, 사건 이력 CALL_HOLD에 그 사유(CONFIG_STALE 포함)가 남는다 (#406)", async () => {
      const w = await world({ verification: "MISMATCH" });
      const incident = await incidentOf(w.incidentId);
      // 감지 이벤트 서버 검증(api)이 사건을 만든 기록에 남긴 보안 이벤트와 같은 모양. 병합된 다른 기록의 줄보다 사건을 만든 기록의 줄을 씁니다.
      const auditRow = (eventId: string, reasons: string[], occurredAt: Date) => ({
        eventId: randomUUID(),
        actorType: "DEVICE" as const,
        actorId: w.deviceIds[0]!,
        action: "DEVICE_EVENT_MISMATCH",
        targetType: "DEVICE",
        targetId: w.deviceIds[0]!,
        result: "FAILURE",
        detail: { securityEvent: true, eventId, incidentId: w.incidentId, reasons, appVersion: "1.0.0", configVersion: "v-old" },
        occurredAt,
      });
      await env.db.insert(auditLogs).values([
        auditRow(randomUUID(), ["CLIP_INCONSISTENT"], new Date(Date.now() - 300_000)),
        auditRow(incident.sourceEventId, ["SCORE_BELOW_THRESHOLD", "CONFIG_STALE"], new Date()),
      ]);
      const app = worker({ alert: NO_SYSTEM_CAP });
      const done = await holdThen119(w, app);
      expect(done.callHoldReason).toBe("MISMATCH");
      const holds = (await eventsOf(w.incidentId)).filter((e) => e.kind === "CALL_HOLD");
      expect(holds).toHaveLength(1);
      expect(holds[0]!.detail).toMatchObject({ reason: "MISMATCH", reasons: ["MISMATCH"], mismatchReasons: ["SCORE_BELOW_THRESHOLD", "CONFIG_STALE"] });
    });

    it("MISMATCH 사건의 보안 이벤트를 찾지 못하면 mismatchReasons는 null이고 보류는 그대로다 (#406)", async () => {
      const w = await world({ verification: "MISMATCH" });
      const done = await holdThen119(w, worker({ alert: NO_SYSTEM_CAP }));
      expect(done.callHoldReason).toBe("MISMATCH");
      expect((await eventsOf(w.incidentId)).find((e) => e.kind === "CALL_HOLD")?.detail).toMatchObject({ mismatchReasons: null });
    });

    it("하루 상한과 MISMATCH가 함께면 보류는 한 번, call_hold_reason은 DAILY_CAP, 이력에는 두 사유가 모두 남는다", async () => {
      const w = await world({ verification: "MISMATCH" });
      await seedCalls(w.recipientId, config.alert.emergency_call_max_per_day);
      const app = worker({ alert: NO_SYSTEM_CAP });
      const done = await holdThen119(w, app);
      expect(done.callHoldReason).toBe("DAILY_CAP");
      const holds = (await eventsOf(w.incidentId)).filter((e) => e.kind === "CALL_HOLD");
      expect(holds).toHaveLength(1);
      expect(holds[0]!.detail).toMatchObject({ reason: "DAILY_CAP", reasons: ["DAILY_CAP", "MISMATCH"] });
    });

    describe("시연 낙상 감지 민감도(`sit`)의 점수 불일치 (부록 B 339번)", () => {
      /** 관리자가 고른 묶음을 한 줄 표에 두고 `run`을 돌린 뒤 지웁니다(표는 한 줄뿐이라 다른 시험에 남기지 않음). */
      async function withPreset(preset: "sit" | "high" | "normal", run: () => Promise<void>) {
        const { user: admin } = await createUser(env.db);
        await env.db.insert(schema.fallSensitivitySettings).values({ preset, updatedBy: admin.id });
        try {
          await run();
        } finally {
          await env.db.delete(schema.fallSensitivitySettings);
        }
      }

      it("시연 묶음이면 MISMATCH 사건은 119 보류 없이 바로 119가 나간다. MISMATCH 표시는 그대로이고 보류 알림·보류 운영 알림은 없다", async () => {
        await withPreset("sit", async () => {
          const w = await world({ verification: "MISMATCH" });
          const app = worker({ alert: NO_SYSTEM_CAP });
          await startRecheck(w, app);
          await frames(w, 0, "LYING");
          expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119", callHoldReason: null, verification: "MISMATCH" });
          expect(await callsOf(w.incidentId)).toHaveLength(1);
          expect(app.mock119.sent).toHaveLength(1);
          expect((await eventsOf(w.incidentId)).filter((e) => e.kind === "CALL_HOLD")).toHaveLength(0);
          expect((await notesOf(w.incidentId)).filter((n) => n.title.includes("119 신고 보류"))).toHaveLength(0);
          expect(app.opsTransport.sent.filter((t) => t.includes("CALL_HOLD_ENTERED"))).toHaveLength(0);
        });
      });

      it("높음 묶음(시연용, #1164)이면 점수 60인 MISMATCH 낙상도 119 보류 없이 119가 나간다", async () => {
        await withPreset("high", async () => {
          const w = await world({ score: 60, verification: "MISMATCH" });
          const app = worker({ alert: NO_SYSTEM_CAP });
          await startRecheck(w, app);
          await frames(w, 0, "LYING");
          expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119", callHoldReason: null, verification: "MISMATCH" });
          expect((await eventsOf(w.incidentId)).find((e) => e.kind === "RECHECK")?.detail).toMatchObject({ isAutoCallEligible: true });
          expect((await eventsOf(w.incidentId)).filter((e) => e.kind === "CALL_HOLD")).toHaveLength(0);
          expect(app.mock119.sent).toHaveLength(1);
        });
      });

      it("높음 묶음은 앉음을 위험 지속으로 보지 않는다. 앉음이 회복 시간을 채우면 회복이다 (#1164, 앉음 판정은 시연 묶음만)", async () => {
        await withPreset("high", async () => {
          const w = await world({ verification: "MISMATCH" });
          const app = worker({ alert: NO_SYSTEM_CAP });
          await startRecheck(w, app);
          await frames(w, 0, "SITTING", { fromSecAgo: config.alert.recovery_hold_sec + 1 });
          expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "RECOVERY_PENDING", recheckResult: "RECOVERED" });
          expect(app.mock119.sent).toHaveLength(0);
        });
      });

      it("높음 묶음이어도 하루 상한에 닿으면 그대로 119 보류(DAILY_CAP)를 거친다 (#1164)", async () => {
        await withPreset("high", async () => {
          const w = await world({ verification: "MISMATCH" });
          await seedCalls(w.recipientId, config.alert.emergency_call_max_per_day);
          const app = worker({ alert: NO_SYSTEM_CAP });
          const done = await holdThen119(w, app);
          expect(done.callHoldReason).toBe("DAILY_CAP");
          const holds = (await eventsOf(w.incidentId)).filter((e) => e.kind === "CALL_HOLD");
          expect(holds).toHaveLength(1);
          expect(holds[0]!.detail).toMatchObject({ reasons: ["DAILY_CAP"] });
        });
      });

      it("보통 묶음이 저장돼 있으면 MISMATCH 사건은 그대로 119 보류를 거친다", async () => {
        await withPreset("normal", async () => {
          const w = await world({ verification: "MISMATCH" });
          const app = worker({ alert: NO_SYSTEM_CAP });
          const done = await holdThen119(w, app);
          expect(done.callHoldReason).toBe("MISMATCH");
        });
      });

      it("시연 묶음이면 점수 60인 MISMATCH 낙상도 자동 신고 조건을 채워 보류 없이 119가 나간다 (#733)", async () => {
        await withPreset("sit", async () => {
          const w = await world({ score: 60, verification: "MISMATCH" });
          const app = worker({ alert: NO_SYSTEM_CAP });
          await startRecheck(w, app);
          await frames(w, 0, "LYING");
          expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119", callHoldReason: null });
          expect((await eventsOf(w.incidentId)).find((e) => e.kind === "RECHECK")?.detail).toMatchObject({ isAutoCallEligible: true });
          expect(await callsOf(w.incidentId)).toHaveLength(1);
        });
      });

      it("보통 묶음이면 점수 60인 낙상은 위험 지속이어도 자동 신고 조건 미달이라 119가 나가지 않는다 (#733)", async () => {
        await withPreset("normal", async () => {
          const w = await world({ score: 60 });
          const app = worker({ alert: NO_SYSTEM_CAP });
          await startRecheck(w, app);
          await frames(w, 0, "LYING");
          expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", recheckResult: "DANGER_PERSISTS" });
          expect((await eventsOf(w.incidentId)).find((e) => e.kind === "RECHECK")?.detail).toMatchObject({ isAutoCallEligible: false });
          expect(await callsOf(w.incidentId)).toHaveLength(0);
        });
      });

      it("시연 묶음이면 재확인 때 앉아 있어도 위험 지속으로 보고 119가 나간다 (부록 B 340번)", async () => {
        await withPreset("sit", async () => {
          const w = await world({ verification: "MISMATCH" });
          const app = worker({ alert: NO_SYSTEM_CAP });
          await startRecheck(w, app);
          await frames(w, 0, "SITTING", { fromSecAgo: config.alert.recovery_hold_sec + 1 });
          expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119", recheckResult: "DANGER_PERSISTS" });
          expect((await eventsOf(w.incidentId)).find((e) => e.kind === "RECHECK")?.detail).toMatchObject({ result: "DANGER_PERSISTS", reason: "NOT_UPRIGHT" });
          expect(app.mock119.sent).toHaveLength(1);
        });
      });

      it("시연 묶음이어도 선 자세가 회복 시간을 채우면 회복으로 119가 나가지 않는다 (부록 B 340번)", async () => {
        await withPreset("sit", async () => {
          const w = await world({ verification: "MISMATCH" });
          const app = worker({ alert: NO_SYSTEM_CAP });
          await startRecheck(w, app);
          await frames(w, 0, "STANDING", { fromSecAgo: config.alert.recovery_hold_sec + 1 });
          expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "RECOVERY_PENDING", recheckResult: "RECOVERED" });
          expect(app.mock119.sent).toHaveLength(0);
        });
      });

      it("보통 묶음이면 재확인 때 앉음이 회복 시간을 채우면 그대로 회복이다", async () => {
        await withPreset("normal", async () => {
          const w = await world();
          const app = worker({ alert: NO_SYSTEM_CAP });
          await startRecheck(w, app);
          await frames(w, 0, "SITTING", { fromSecAgo: config.alert.recovery_hold_sec + 1 });
          expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "RECOVERY_PENDING", recheckResult: "RECOVERED" });
        });
      });

      it("시연 묶음이어도 하루 상한에 닿으면 보류하고, 사유에 MISMATCH는 넣지 않는다", async () => {
        await withPreset("sit", async () => {
          const w = await world({ verification: "MISMATCH" });
          await seedCalls(w.recipientId, config.alert.emergency_call_max_per_day);
          const app = worker({ alert: NO_SYSTEM_CAP });
          const done = await holdThen119(w, app);
          expect(done.callHoldReason).toBe("DAILY_CAP");
          const holds = (await eventsOf(w.incidentId)).filter((e) => e.kind === "CALL_HOLD");
          expect(holds).toHaveLength(1);
          expect(holds[0]!.detail).toMatchObject({ reason: "DAILY_CAP", reasons: ["DAILY_CAP"] });
          expect(holds[0]!.detail).not.toHaveProperty("mismatchReasons");
        });
      });
    });

    it("하루 상한에 닿기 전(4건)이면 보류 없이 바로 119다", async () => {
      const w = await world();
      await seedCalls(w.recipientId, config.alert.emergency_call_max_per_day - 1);
      const app = worker({ alert: NO_SYSTEM_CAP });
      await startRecheck(w, app);
      await frames(w, 0, "LYING");
      await app.process(await lastTimer(w.incidentId, "RECHECK"));
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119", callHoldReason: null });
    });

    it("보류 중 보류 알림이 1·2차 모두 발송 실패하면(DLQ 처리기) 5분이 아니라 call_hold_unreached_wait_sec 뒤에 재확인하고, 위험 지속이면 119가 나간다. 원래 5분 타이머는 버려진다 (부록 B 306번)", async () => {
      const w = await world({ verification: "MISMATCH" });
      const app = worker({ alert: NO_SYSTEM_CAP });
      await startRecheck(w, app);
      await frames(w, 0, "LYING");
      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      const held = await incidentOf(w.incidentId);
      expect(held).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "CALL_HOLD" });
      const [originalTimer] = await timers(w.incidentId, "CALL_HOLD");

      const holdIds = new Set((await notesOf(w.incidentId)).filter((n) => n.title.includes("119 신고 보류")).map((n) => n.id));
      const holdPushes = (await queued(w.incidentId, "PUSH_SEND")).filter((p) => p.message.type === "PUSH_SEND" && holdIds.has(p.message.payload.notificationId));
      expect(holdPushes).toHaveLength(2);
      const opsAlerts: string[] = [];
      for (const push of holdPushes) {
        const outcome = await processDlqMessage(
          {
            db: env.db,
            outbox: env.outbox,
            sqs: { delete: async () => undefined },
            alert: config.alert,
            logger: logger(),
            sendOpsAlert: async (input) => {
              opsAlerts.push(input.reason ?? "");
              return { status: "SENT", attempts: 1 };
            },
            report119: (outbox, request) => app.emergency.report(outbox, request),
          },
          received(push.message),
        );
        expect(outcome).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
      }
      expect(opsAlerts).toEqual(["CALL_HELD", "CALL_HELD"]);
      expect(await callsOf(w.incidentId)).toHaveLength(0);
      const advanced = await incidentOf(w.incidentId);
      expect(advanced).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "CALL_HOLD" });
      expect(advanced.timerDueAt!.getTime()).toBeLessThan(held.timerDueAt!.getTime());
      expect(advanced.timerDueAt!.getTime() - Date.now()).toBeLessThanOrEqual(config.alert.call_hold_unreached_wait_sec * 1000 + 5_000);
      const advancedTimer = (await timers(w.incidentId, "CALL_HOLD")).at(-1)!;
      expect(advancedTimer.delaySec).toBe(config.alert.call_hold_unreached_wait_sec);

      // 원래 5분 타이머가 와도 마감이 달라 지난 타이머로 버려집니다.
      expect(await app.process(originalTimer!.message)).not.toBe("PROCESSED");
      expect(await incidentOf(w.incidentId)).toMatchObject({ timerPhase: "CALL_HOLD", timerDueAt: advanced.timerDueAt });

      // 앞당긴 타이머 → 재확인 → 위험 지속 → 119(다시 보류하지 않음)
      expect(await app.process(advancedTimer.message)).toBe("PROCESSED");
      await tick();
      expect(await incidentOf(w.incidentId)).toMatchObject({ timerPhase: "RECHECK", recheckResult: null });
      await frames(w, 0, "LYING");
      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
      expect(await callsOf(w.incidentId)).toHaveLength(1);
      expect(app.mock119.sent).toHaveLength(1);
    });

    it("보류 중에 조치하면 보류 타이머는 아무것도 하지 않는다", async () => {
      const w = await world({ verification: "MISMATCH" });
      const app = worker({ alert: NO_SYSTEM_CAP });
      await startRecheck(w, app);
      await frames(w, 0, "LYING");
      await app.process(await lastTimer(w.incidentId, "RECHECK"));
      await env.db.update(incidents).set({ status: "RESOLVED", timerPhase: null, timerDueAt: null, closedAt: new Date() }).where(eq(incidents.id, w.incidentId));
      const [holdTimer] = await timers(w.incidentId, "CALL_HOLD");
      expect(await app.process(holdTimer!.message)).not.toBe("PROCESSED");
      expect(await callsOf(w.incidentId)).toHaveLength(0);
    });

    it("담당자가 고른 119(MANUAL)는 하루 상한에 닿아도 막지 않는다", async () => {
      const w = await world();
      await seedCalls(w.recipientId, config.alert.emergency_call_max_per_day);
      await env.db.update(incidents).set({ status: "RESOLVED", timerPhase: null, timerDueAt: null, closedAt: new Date() }).where(eq(incidents.id, w.incidentId));
      const app = worker({ alert: NO_SYSTEM_CAP });
      expect(await app.emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "MANUAL", isClosedAllowed: true })).toMatchObject({ kind: "ACCEPTED" });
    });
  });

  describe("119 보류 중 담당자 누구에게도 알림이 닿지 않고 재확인이 위험 지속이면 자동 신고 조건이 모자라도 119 (#556, 부록 B 307번)", () => {
    const DANGER_TITLE = "[위험 지속] 확인 필요";
    const HOLD_TITLE = "119 신고 보류";
    const LOW = () => config.fall.high_score_threshold - 1;

    function dlq(app: ReturnType<typeof worker>) {
      return {
        db: env.db,
        outbox: env.outbox,
        sqs: { delete: async () => undefined },
        alert: config.alert,
        logger: logger(),
        sendOpsAlert: async () => ({ status: "SENT" as const, attempts: 1 }),
        report119: (outbox: typeof env.outbox, request: Parameters<typeof app.emergency.report>[1]) => app.emergency.report(outbox, request),
      };
    }
    const pushesOf = async (incidentId: string, title: string) => {
      const ids = new Set((await notesOf(incidentId)).filter((n) => n.title.includes(title)).map((n) => n.id));
      return (await queued(incidentId, "PUSH_SEND")).filter((p) => p.message.type === "PUSH_SEND" && ids.has(p.message.payload.notificationId)).map((p) => p.message);
    };
    const notEligibleOps = (app: ReturnType<typeof worker>) => app.opsTransport.sent.filter((s) => s.includes("AUTO_CALL_NOT_ELIGIBLE"));

    /**
     * 의심 점수가 기준 미만이고 점수 불일치(MISMATCH)인 낙상을 2차 담당자 발송 실패(DLQ 처리기와 같은 호출, 사유 `PUSH_FAILED`)로 119 보류에 넣습니다.
     * 보류가 없었다면 점수와 상관없이 119였을 경로입니다(부록 B 307번 판단 근거).
     */
    async function holdLowScore(app: ReturnType<typeof worker>): Promise<World> {
      const w = await world({ score: LOW(), verification: "MISMATCH" });
      expect(await app.emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "PUSH_FAILED", isRejectedInCallHold: true })).toMatchObject({ kind: "NO_CHANGE", reason: "HELD" });
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "CALL_HOLD", callHoldReason: "MISMATCH" });
      expect(await pushesOf(w.incidentId, HOLD_TITLE)).toHaveLength(2);
      return w;
    }

    /** 보류 알림의 발송 실패를 DLQ 처리기로 처리합니다. 모두 119로 넘기지 않습니다. */
    async function failInDlq(app: ReturnType<typeof worker>, messages: QueueMessage[]) {
      const outcomes = [];
      for (const message of messages) {
        outcomes.push(await processDlqMessage(dlq(app), received(message)));
      }
      return outcomes;
    }

    /** 지금 마감의 `CALL_HOLD` 타이머로 보류를 끝내고 재확인 → 위험 지속(누움)까지 보냅니다. */
    async function endHoldAndRecheck(w: World, app: ReturnType<typeof worker>) {
      const due = (await incidentOf(w.incidentId)).timerDueAt!.toISOString();
      const holdTimer = (await timers(w.incidentId, "CALL_HOLD")).find((t) => t.message.type === "ESCALATION_TIMER" && t.message.payload.dueAt === due)!;
      expect(await app.process(holdTimer.message)).toBe("PROCESSED");
      await tick();
      expect(await incidentOf(w.incidentId)).toMatchObject({ timerPhase: "RECHECK", recheckResult: null });
      await frames(w, 0, "LYING");
      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      await tick();
    }

    it("보류 알림이 담당자 모두에게 실패하고 재확인이 위험 지속이면 점수가 기준 미만이어도 119(모의)로 넘어가고 접수 기록이 사유 PUSH_FAILED로 1건 생긴다. 운영 알림과 \"[위험 지속]\" 알림은 보내지 않는다", async () => {
      const app = worker({ alert: NO_SYSTEM_CAP });
      const w = await holdLowScore(app);
      expect(await failInDlq(app, await pushesOf(w.incidentId, HOLD_TITLE))).toEqual([
        { kind: "HANDLED", reason: "CALL_HELD" },
        { kind: "HANDLED", reason: "CALL_HELD" },
      ]);
      expect(await callsOf(w.incidentId)).toHaveLength(0);

      await endHoldAndRecheck(w, app);
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119", recheckResult: "DANGER_PERSISTS" });
      const calls = await callsOf(w.incidentId);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.trigger).toBe("PUSH_FAILED");
      expect(app.mock119.sent).toHaveLength(1);
      // 보류는 사건마다 한 번이라 게이트가 다시 막지 않습니다(보류 알림·보류 이력이 늘지 않음).
      expect((await notesOf(w.incidentId)).filter((n) => n.title.includes(HOLD_TITLE))).toHaveLength(2);
      expect((await eventsOf(w.incidentId)).filter((e) => e.kind === "CALL_HOLD")).toHaveLength(1);
      // 275·277번의 알림은 보내지 않습니다([제안]).
      expect((await notesOf(w.incidentId)).filter((n) => n.title === DANGER_TITLE)).toHaveLength(0);
      expect(notEligibleOps(app)).toHaveLength(0);
      const recheck = (await eventsOf(w.incidentId)).filter((e) => e.kind === "RECHECK").at(-1)!;
      expect(recheck.detail).toMatchObject({ result: "DANGER_PERSISTS", isAutoCallEligible: false, autoCallBlockedReason: "SCORE_BELOW_HIGH_THRESHOLD", isCallHoldUnreached: true });

      // 같은 재확인 타이머가 다시 와도 접수는 1건입니다.
      await app.process(await lastTimer(w.incidentId, "RECHECK"));
      expect(await callsOf(w.incidentId)).toHaveLength(1);
    });

    it("보류 중 한 사람이라도 보류 알림을 받았으면 119가 없고, 지금처럼 운영 알림과 \"[위험 지속]\" 알림을 보낸다", async () => {
      const app = worker({ alert: NO_SYSTEM_CAP });
      const w = await holdLowScore(app);
      const [mine, theirs] = await pushesOf(w.incidentId, HOLD_TITLE);
      expect(theirs!.type === "PUSH_SEND").toBe(true);
      if (theirs!.type === "PUSH_SEND") {
        await env.db.update(notifications).set({ status: "DELIVERED" }).where(eq(notifications.id, theirs!.payload.notificationId));
      }
      expect(await failInDlq(app, [mine!])).toEqual([{ kind: "HANDLED", reason: "CALL_HELD" }]);

      await endHoldAndRecheck(w, app);
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", recheckResult: "DANGER_PERSISTS", timerPhase: null });
      expect(await callsOf(w.incidentId)).toHaveLength(0);
      expect(app.mock119.sent).toHaveLength(0);
      expect((await notesOf(w.incidentId)).filter((n) => n.title === DANGER_TITLE).map((n) => n.userId).sort()).toEqual([w.first, w.second].sort());
      expect(notEligibleOps(app)).toHaveLength(1);
      const recheck = (await eventsOf(w.incidentId)).filter((e) => e.kind === "RECHECK").at(-1)!;
      expect((recheck.detail as Record<string, unknown>).isCallHoldUnreached).toBeUndefined();
    });

    it("재확인 결과를 처리할 때 보류 알림이 아직 재시도 중이면 \"모두 실패\"가 아니라 지금 규칙(\"[위험 지속]\" 알림)을 따르고, 늦게 온 보류 알림 실패 뒤 그 알림까지 전원 실패하면 부록 B 277번으로 119가 된다", async () => {
      const app = worker({ alert: NO_SYSTEM_CAP });
      const w = await holdLowScore(app);
      const holdPushes = await pushesOf(w.incidentId, HOLD_TITLE);

      // 보류 알림은 아직 QUEUED(워커가 재시도 중). 5분 보류가 끝나 재확인이 위험 지속이 됩니다.
      await endHoldAndRecheck(w, app);
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null });
      expect(await callsOf(w.incidentId)).toHaveLength(0);
      const dangerPushes = await pushesOf(w.incidentId, DANGER_TITLE);
      expect(dangerPushes).toHaveLength(2);
      expect(notEligibleOps(app)).toHaveLength(1);

      // 늦게 DLQ에 온 보류 알림 실패는 보류가 끝난 뒤라도 119의 근거가 아닙니다(부록 B 305번).
      expect(await failInDlq(app, holdPushes)).toEqual([
        { kind: "HANDLED", reason: "CALL_HELD" },
        { kind: "HANDLED", reason: "CALL_HELD" },
      ]);
      expect(await callsOf(w.incidentId)).toHaveLength(0);

      // "[위험 지속]" 알림이 대상자 전원에게 실패하면 사건이 알림 없이 멈추지 않고 119로 갑니다(부록 B 277번, PR #498).
      expect(await failInDlq(app, dangerPushes)).toEqual([
        { kind: "HANDLED", reason: "WAITING_OTHER_RECIPIENTS" },
        { kind: "HANDLED", reason: "ESCALATED_119" },
      ]);
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
      const calls = await callsOf(w.incidentId);
      expect(calls.map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
    });

    it("119를 부르기 전에 멈추면(접수 함수가 던짐) 같은 트랜잭션의 재확인 타이머가 재확인부터 다시 해, 다시 위험 지속일 때만 119로 간다", async () => {
      let isCrashing = true;
      const app = worker({
        alert: NO_SYSTEM_CAP,
        beforeReport: async () => {
          if (isCrashing) {
            throw new Error("시험: 119를 부르기 전에 멈춤");
          }
        },
      });
      const w = await holdLowScore(app);
      await failInDlq(app, await pushesOf(w.incidentId, HOLD_TITLE));
      await endHoldAndRecheck(w, app);
      const stuck = await incidentOf(w.incidentId);
      expect(stuck).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "RECHECK", recheckResult: "DANGER_PERSISTS" });
      expect(await callsOf(w.incidentId)).toHaveLength(0);

      isCrashing = false;
      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      await tick();
      expect(await incidentOf(w.incidentId)).toMatchObject({ timerPhase: "RECHECK", recheckResult: null });
      expect(await callsOf(w.incidentId)).toHaveLength(0);
      await frames(w, 0, "LYING");
      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
      expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
    });

    it("보류를 거치지 않은 사건은 2차 알림이 모두 실패했어도 자동 신고 조건을 못 채우면 지금처럼 119가 없다", async () => {
      const w = await world({ score: LOW() });
      const app = worker({ alert: NO_SYSTEM_CAP });
      await env.db.update(notifications).set({ status: "FAILED" }).where(eq(notifications.incidentId, w.incidentId));
      await startRecheck(w, app);
      await frames(w, 0, "LYING");
      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null });
      expect(await callsOf(w.incidentId)).toHaveLength(0);
      expect(notEligibleOps(app)).toHaveLength(1);
    });

    it("재확인이 회복이면 보류 알림이 모두 실패했어도 119가 없다", async () => {
      const app = worker({ alert: NO_SYSTEM_CAP });
      const w = await holdLowScore(app);
      await failInDlq(app, await pushesOf(w.incidentId, HOLD_TITLE));
      const due = (await incidentOf(w.incidentId)).timerDueAt!.toISOString();
      const holdTimer = (await timers(w.incidentId, "CALL_HOLD")).find((t) => t.message.type === "ESCALATION_TIMER" && t.message.payload.dueAt === due)!;
      expect(await app.process(holdTimer.message)).toBe("PROCESSED");
      await tick();
      await frames(w, 0, "SIT_OR_STAND");
      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "RECOVERY_PENDING" });
      expect(await callsOf(w.incidentId)).toHaveLength(0);
    });

    describe("보류를 거친 사건의 늦은 발송 실패와 담당자 0명인 사건 (#566, 부록 B 309·310·311번)", () => {
      /** 이 사건의 일반 2차 단계 알림(보류 알림도 "[위험 지속]" 알림도 아님)과 그 발송 메시지. 워커가 재시도 중인 모양(`QUEUED`)입니다. */
      async function secondStepAlert(w: World) {
        const [row] = await env.db
          .insert(notifications)
          .values({ userId: w.second, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId: w.incidentId, step: 2, status: "QUEUED", title: "2차 알림", body: "본문" })
          .returning();
        return createEnvelope({
          type: "PUSH_SEND",
          idempotencyKey: idempotencyKey.pushSend(row!.id),
          traceId: w.traceId,
          incidentId: w.incidentId,
          payload: { notificationId: row!.id, step: 2, target: "ASSIGNEE" },
        });
      }
      /** 지금 마감의 `CALL_HOLD` 타이머로 보류를 끝내고 재확인을 시작만 합니다(결과 전). */
      async function endHold(w: World, app: ReturnType<typeof worker>) {
        const due = (await incidentOf(w.incidentId)).timerDueAt!.toISOString();
        const holdTimer = (await timers(w.incidentId, "CALL_HOLD")).find((t) => t.message.type === "ESCALATION_TIMER" && t.message.payload.dueAt === due)!;
        expect(await app.process(holdTimer.message)).toBe("PROCESSED");
        await tick();
        expect(await incidentOf(w.incidentId)).toMatchObject({ timerPhase: "RECHECK", recheckResult: null });
      }
      const removeAssignees = (w: World) => env.db.delete(recipientAssignments).where(eq(recipientAssignments.recipientId, w.recipientId));
      const outcomeOf = (o: Awaited<ReturnType<typeof processDlqMessage>>) => (o.kind === "HANDLED" ? o.reason : o.kind);

      // ---- 309번: 보류 끝 전에 만든 일반 2차 알림의 늦은 발송 실패 ----

      it.each([
        { name: "위험 지속(자동 신고 조건을 채움)이면 119가 사유 NO_RESPONSE로 1건 생긴다", posture: "LYING" as const, calls: ["NO_RESPONSE"], status: "ESCALATED_119" },
        { name: "회복이면 119가 없다", posture: "SIT_OR_STAND" as const, calls: [], status: "RECOVERY_PENDING" },
      ])(
        "2차 무응답·발송 실패로 보류에 들어간 사건에서 보류 전에 만든 일반 2차 알림의 실패를 보류 끝 재확인 중에 처리하면 바로 119가 아니고, 재확인이 $name",
        async ({ posture, calls, status }) => {
          const app = worker({ alert: NO_SYSTEM_CAP });
          const w = await world({ verification: "MISMATCH" });
          const late = await secondStepAlert(w);
          // 다른 2차 알림의 발송 실패(DLQ 처리기와 같은 호출)가 점수 불일치로 사건을 보류에 넣습니다.
          expect(await app.emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "PUSH_FAILED", isRejectedInCallHold: true })).toMatchObject({ kind: "NO_CHANGE", reason: "HELD" });
          await endHold(w, app);

          // 바꾼 동작: 전에는 이 실패가 2차 담당자 발송 실패로 읽혀 재확인 결과를 기다리지 않고 119 접수를 불렀습니다.
          expect(outcomeOf(await processDlqMessage(dlq(app), received(late)))).toBe("CALL_HELD");
          expect(await callsOf(w.incidentId)).toHaveLength(0);
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "RECHECK", recheckResult: null });

          await frames(w, 0, posture);
          expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
          await tick();
          expect((await incidentOf(w.incidentId)).status).toBe(status);
          expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(calls);
        },
      );

      it("보류 끝 재확인이 이미 \"위험 지속인데 자동 신고 조건 미달\"로 판정한 뒤 처리된 늦은 일반 2차 알림 실패는 그 처리를 그대로 두고 119로 넘기지 않는다 (부록 B 309번 [제안])", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await holdLowScore(app);
        const late = await secondStepAlert(w);
        // 보류 알림은 받았습니다(307·311번이 걸리지 않음).
        await env.db.update(notifications).set({ status: "DELIVERED" }).where(and(eq(notifications.incidentId, w.incidentId), sql`${notifications.title} like ${"%" + HOLD_TITLE + "%"}`));
        await endHoldAndRecheck(w, app);
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null, recheckResult: "DANGER_PERSISTS" });
        expect(outcomeOf(await processDlqMessage(dlq(app), received(late)))).toBe("CALL_HELD");
        expect(await callsOf(w.incidentId)).toHaveLength(0);
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null });
      });

      it("늦은 일반 2차 알림 실패를 처리하는 DLQ 처리기 2대와 보류 끝 재확인 타이머가 겹쳐도 119는 재확인 결과로 한 번만 생긴다 (부록 B 309번)", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await world({ verification: "MISMATCH" });
        const late = await secondStepAlert(w);
        expect(await app.emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "PUSH_FAILED", isRejectedInCallHold: true })).toMatchObject({ kind: "NO_CHANGE", reason: "HELD" });
        await endHold(w, app);
        await frames(w, 0, "LYING");
        const recheckTimer = await lastTimer(w.incidentId, "RECHECK");
        const [one, two, timer] = await Promise.all([processDlqMessage(dlq(app), received(late)), processDlqMessage(dlq(app), received(late)), app.process(recheckTimer)]);
        expect([outcomeOf(one), outcomeOf(two)].sort()).toEqual(["CALL_HELD", "DUPLICATE"]);
        expect(timer).toBe("PROCESSED");
        await tick();
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
        expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["NO_RESPONSE"]);
      });

      it("보류를 거치지 않은 사건의 2차 알림 발송 실패는 지금처럼 바로 119로 간다", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await world();
        const late = await secondStepAlert(w);
        expect(outcomeOf(await processDlqMessage(dlq(app), received(late)))).toBe("ESCALATED_119");
        expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
      });

      // ---- 310번: 1·2차 담당자가 0명인 사건 ----

      it("1·2차 담당자가 0명인 사건은 보류 알림 없이 call_hold_unreached_wait_sec 뒤 재확인하고, 위험 지속이면 점수가 기준 미만이어도 119(모의)로 넘어가 접수 기록이 1건 생긴다", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await world({ score: LOW(), verification: "MISMATCH" });
        await removeAssignees(w);
        expect(await app.emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "PUSH_FAILED", isRejectedInCallHold: true })).toMatchObject({ kind: "NO_CHANGE", reason: "HELD" });
        const held = await incidentOf(w.incidentId);
        expect(held).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "CALL_HOLD", callHoldReason: "MISMATCH" });
        expect(held.timerDueAt!.getTime() - Date.now()).toBeLessThanOrEqual((config.alert.call_hold_unreached_wait_sec + 5) * 1000);
        expect(await pushesOf(w.incidentId, HOLD_TITLE)).toHaveLength(0);
        const [holdTimer] = await timers(w.incidentId, "CALL_HOLD");
        expect(holdTimer).toMatchObject({ delaySec: config.alert.call_hold_unreached_wait_sec });

        await endHoldAndRecheck(w, app);
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119", recheckResult: "DANGER_PERSISTS" });
        expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
        expect(app.mock119.sent).toHaveLength(1);
        expect(notEligibleOps(app)).toHaveLength(0);
        const recheck = (await eventsOf(w.incidentId)).filter((e) => e.kind === "RECHECK").at(-1)!;
        expect(recheck.detail).toMatchObject({ result: "DANGER_PERSISTS", isAutoCallEligible: false, isCallHoldUnreached: true });
      });

      it("담당자 0명인 사건도 보류를 거치지 않았으면 자동 신고 조건을 못 채운 위험 지속에 119가 없다(지금 규칙)", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await world({ score: LOW() });
        await removeAssignees(w);
        await startRecheck(w, app);
        await frames(w, 0, "LYING");
        expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null });
        expect(await callsOf(w.incidentId)).toHaveLength(0);
        expect(notEligibleOps(app)).toHaveLength(1);
      });

      it("담당자 0명으로 보류에 들어갔어도 재확인 결과를 처리할 때 담당자가 배정돼 있으면 지금 규칙(\"[위험 지속]\" 알림과 운영 알림)을 따른다 (부록 B 310번 [제안])", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await world({ score: LOW(), verification: "MISMATCH" });
        await removeAssignees(w);
        expect(await app.emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "PUSH_FAILED", isRejectedInCallHold: true })).toMatchObject({ kind: "NO_CHANGE", reason: "HELD" });
        await env.db.insert(recipientAssignments).values({ recipientId: w.recipientId, userId: w.first, alertPriority: 1 });
        await endHoldAndRecheck(w, app);
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null });
        expect(await callsOf(w.incidentId)).toHaveLength(0);
        expect((await notesOf(w.incidentId)).filter((n) => n.title === DANGER_TITLE).map((n) => n.userId)).toEqual([w.first]);
        expect(notEligibleOps(app)).toHaveLength(1);
      });

      // ---- 311번: 보류 끝 재확인 뒤 늦게 모두 실패한 보류 알림 ----

      /**
       * 보류 전에 "[위험 지속]" 알림을 받은 사건: 재확인이 위험 지속·조건 미달이라 1·2차에게 "[위험 지속]" 알림을 보내고,
       * 그 알림이 전원 실패해(부록 B 277번) 119를 부르지만 점수 불일치로 보류에 들어갑니다. `receivedBy`면 그 사람은 "[위험 지속]" 알림을 받았고,
       * 보류는 다른 2차 발송 실패(같은 접수 호출)가 넣습니다.
       */
      async function heldAfterDangerAlert(app: ReturnType<typeof worker>, options: { receivedBy?: "first" } = {}) {
        const w = await world({ score: LOW(), verification: "MISMATCH" });
        await startRecheck(w, app);
        await frames(w, 0, "LYING");
        expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
        await tick();
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null, callHoldReason: null });
        const dangerPushes = await pushesOf(w.incidentId, DANGER_TITLE);
        expect(dangerPushes).toHaveLength(2);
        if (options.receivedBy === "first") {
          const mine = (await notesOf(w.incidentId)).find((n) => n.title === DANGER_TITLE && n.userId === w.first)!;
          await env.db.update(notifications).set({ status: "DELIVERED" }).where(eq(notifications.id, mine.id));
          const other = dangerPushes.find((p) => p.type === "PUSH_SEND" && p.payload.notificationId !== mine.id)!;
          expect((await failInDlq(app, [other])).map(outcomeOf)).toEqual(["OTHER_RECIPIENT_RECEIVED"]);
          expect(await app.emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "PUSH_FAILED", isRejectedInCallHold: true })).toMatchObject({ kind: "NO_CHANGE", reason: "HELD" });
        } else {
          expect((await failInDlq(app, dangerPushes)).map(outcomeOf)).toEqual(["WAITING_OTHER_RECIPIENTS", "CALL_HELD"]);
        }
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "CALL_HOLD", callHoldReason: "MISMATCH" });
        expect(await pushesOf(w.incidentId, HOLD_TITLE)).toHaveLength(2);
        return w;
      }

      it("보류 전 \"[위험 지속]\" 알림이 모두 실패한 사건에서 보류 끝 재확인이 조건 미달로 끝난 뒤 보류 알림이 늦게 모두 실패하면 119(모의)로 넘어가 접수 기록이 1건 생긴다 (부록 B 311번)", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await heldAfterDangerAlert(app);
        const holdPushes = await pushesOf(w.incidentId, HOLD_TITLE);

        // 보류 알림은 아직 재시도 중이라 보류 끝 재확인은 307번에 걸리지 않고, "[위험 지속]" 알림은 이미 보낸 사람이라 다시 가지 않습니다.
        await endHoldAndRecheck(w, app);
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null, recheckResult: "DANGER_PERSISTS" });
        expect((await notesOf(w.incidentId)).filter((n) => n.title === DANGER_TITLE)).toHaveLength(2);
        expect(await callsOf(w.incidentId)).toHaveLength(0);

        // 첫 보류 알림 실패: 다른 보류 알림이 아직 재시도 중이라 넘기지 않습니다. 마지막 실패가 119로 넘깁니다.
        expect((await failInDlq(app, holdPushes)).map(outcomeOf)).toEqual(["CALL_HELD", "ESCALATED_119"]);
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
        expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
        expect(app.mock119.sent).toHaveLength(1);
      });

      it("보류 전 \"[위험 지속]\" 알림을 한 사람이라도 받았으면 보류 알림이 늦게 모두 실패해도 119로 넘기지 않는다 (부록 B 311번)", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await heldAfterDangerAlert(app, { receivedBy: "first" });
        const holdPushes = await pushesOf(w.incidentId, HOLD_TITLE);
        await endHoldAndRecheck(w, app);
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null });
        expect((await failInDlq(app, holdPushes)).map(outcomeOf)).toEqual(["CALL_HELD", "CALL_HELD"]);
        expect(await callsOf(w.incidentId)).toHaveLength(0);
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null });
      });

      it("보류 끝 재확인 결과가 나오기 전(재확인 중)에 처리된 보류 알림의 늦은 실패는 311번으로 119를 부르지 않고 재확인(307번)이 정한다", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await heldAfterDangerAlert(app);
        const holdPushes = await pushesOf(w.incidentId, HOLD_TITLE);
        await endHold(w, app);
        expect((await failInDlq(app, holdPushes)).map(outcomeOf)).toEqual(["CALL_HELD", "CALL_HELD"]);
        expect(await callsOf(w.incidentId)).toHaveLength(0);
        await frames(w, 0, "LYING");
        expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
        await tick();
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
        expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
        const recheck = (await eventsOf(w.incidentId)).filter((e) => e.kind === "RECHECK").at(-1)!;
        expect(recheck.detail).toMatchObject({ isCallHoldUnreached: true });
      });

      it("마지막 보류 알림 실패를 처리하는 DLQ 처리기 2대와 보류 끝 재확인 타이머가 겹쳐도 119 접수는 한 번이다 (부록 B 307·311번)", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await heldAfterDangerAlert(app);
        const [first, last] = await pushesOf(w.incidentId, HOLD_TITLE);
        expect((await failInDlq(app, [first!])).map(outcomeOf)).toEqual(["CALL_HELD"]);
        await endHold(w, app);
        await frames(w, 0, "LYING");
        const recheckTimer = await lastTimer(w.incidentId, "RECHECK");
        const [a, b, timer] = await Promise.all([processDlqMessage(dlq(app), received(last!)), processDlqMessage(dlq(app), received(last!)), app.process(recheckTimer)]);
        expect(timer).toBe("PROCESSED");
        expect([outcomeOf(a), outcomeOf(b)]).toContain("DUPLICATE");
        await tick();
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
        expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
        expect(app.mock119.sent).toHaveLength(1);
      });

      it("보류 알림 두 건의 늦은 실패를 DLQ 처리기 2대가 동시에 처리해도 119 접수는 한 번이다 (부록 B 311번)", async () => {
        const app = worker({ alert: NO_SYSTEM_CAP });
        const w = await heldAfterDangerAlert(app);
        const holdPushes = await pushesOf(w.incidentId, HOLD_TITLE);
        await endHoldAndRecheck(w, app);
        // 워커가 둘 다 `FAILED`로 남긴 뒤 DLQ로 보낸 모양입니다.
        const holdIds = holdPushes.map((p) => (p.type === "PUSH_SEND" ? p.payload.notificationId : ""));
        for (const id of holdIds) {
          await env.db.update(notifications).set({ status: "FAILED" }).where(eq(notifications.id, id));
        }
        const outcomes = await Promise.all(holdPushes.map((p) => processDlqMessage(dlq(app), received(p))));
        expect(outcomes.map(outcomeOf).filter((r) => r === "ESCALATED_119")).toHaveLength(1);
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
        expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
        expect(app.mock119.sent).toHaveLength(1);
      });

      // ---- 312번: 늦게(만든 지 alert.stale_message_min 넘게) 처리한 보류 알림 실패는 311번을 늦은 메시지 규칙보다 먼저 봄 (#579) ----

      describe("늦게 처리한 보류 알림 실패의 판정 순서 (#579, 부록 B 312번, F-ESC-08 3·4번)", () => {
        /** 같은 발송 메시지를 만든 지 `alert.stale_message_min` + 1분 지난 것으로 바꿉니다(DLQ에 늦게 닿은 모양). */
        const staleOf = (message: QueueMessage): QueueMessage => ({
          ...message,
          createdAt: new Date(Date.now() - (config.alert.stale_message_min * 60 + 60) * 1000).toISOString(),
        });
        /** 운영 알림을 받아 두는 DLQ 처리기. 그 밖은 `dlq(app)`과 같습니다. */
        function dlqWithAlerts(app: ReturnType<typeof worker>) {
          const alerts: OpsAlertInput[] = [];
          const deps = {
            ...dlq(app),
            sendOpsAlert: async (input: OpsAlertInput) => {
              alerts.push(input);
              return { status: "SENT" as const, attempts: 1 };
            },
          };
          return { deps, alerts };
        }
        /** `dlq-handler`의 `main.ts`처럼 접수 함수에 `onChanged`를 넘기는 DLQ 처리기(#522). 처리기 2대가 겹칠 때 사건을 바꾼 쪽이 결과를 남깁니다. */
        const dlqLikeMain = (app: ReturnType<typeof worker>) => ({
          ...dlq(app),
          report119: (outbox: typeof env.outbox, request: Parameters<typeof app.emergency.report>[1], hooks?: Pick<Parameters<typeof app.emergency.report>[1], "onChanged">) =>
            app.emergency.report(outbox, { ...request, ...hooks }),
        });
        /** 사건을 감지된 지 `alert.resume_limit_hour` + 1분 지난 것으로 바꿉니다. */
        const ageOverResumeLimit = (w: World) =>
          env.db
            .update(incidents)
            .set({ detectedAt: new Date(Date.now() - (config.alert.resume_limit_hour * 3600 + 60) * 1000) })
            .where(eq(incidents.id, w.incidentId));
        const notResumedOf = async (w: World) => (await notesOf(w.incidentId)).filter((n) => n.type === "INCIDENT_NOT_RESUMED");
        const dlqResultsOf = async (messages: QueueMessage[]) => {
          const ids = messages.map((m) => (m.type === "PUSH_SEND" ? m.payload.notificationId : ""));
          return (await notesOf(messages[0]!.incidentId!)).filter((n) => ids.includes(n.id)).map((n) => n.dlqResult);
        };
        const handledReasons = (alerts: OpsAlertInput[]) => alerts.filter((a) => a.kind === "DLQ_MESSAGE_HANDLED").map((a) => a.reason);

        it("311번 조건을 모두 만족하는 사건에서 마지막 보류 알림 실패가 만든 지 stale_message_min + 1분 지나 처리돼도 119(모의)로 넘어가 접수 기록(PUSH_FAILED)이 1건 생긴다", async () => {
          const app = worker({ alert: NO_SYSTEM_CAP });
          const w = await heldAfterDangerAlert(app);
          const holdPushes = (await pushesOf(w.incidentId, HOLD_TITLE)).map(staleOf);
          await endHoldAndRecheck(w, app);
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null, recheckResult: "DANGER_PERSISTS" });

          // 첫 실패: 다른 보류 알림이 아직 재시도 중이라 311번을 만족하지 않아 지금처럼 늦은 메시지(STALE_HELD)입니다. 마지막 실패가 119로 넘깁니다.
          expect((await failInDlq(app, holdPushes)).map(outcomeOf)).toEqual(["STALE_HELD", "ESCALATED_119"]);
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
          expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
          expect(app.mock119.sent).toHaveLength(1);
          expect(await dlqResultsOf(holdPushes)).toEqual(expect.arrayContaining(["STALE_HELD", "ADVANCED"]));
          expect(await notResumedOf(w)).toHaveLength(0);
        });

        it("늦은 보류 알림 실패라도 \"[위험 지속]\" 알림을 누가 받았으면 311번을 만족하지 않아 119가 없고 STALE_HELD로 남는다", async () => {
          const app = worker({ alert: NO_SYSTEM_CAP });
          const w = await heldAfterDangerAlert(app, { receivedBy: "first" });
          const holdPushes = (await pushesOf(w.incidentId, HOLD_TITLE)).map(staleOf);
          await endHoldAndRecheck(w, app);
          expect((await failInDlq(app, holdPushes)).map(outcomeOf)).toEqual(["STALE_HELD", "STALE_HELD"]);
          expect(await callsOf(w.incidentId)).toHaveLength(0);
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null });
          expect(await dlqResultsOf(holdPushes)).toEqual(["STALE_HELD", "STALE_HELD"]);
          expect(await notResumedOf(w)).toHaveLength(0);
        });

        it("보류 끝 재확인이 아직 끝나지 않았을 때 처리한 늦은 보류 알림 실패는 119가 없고 STALE_HELD로 남으며, 재확인(307번)이 정한다", async () => {
          const app = worker({ alert: NO_SYSTEM_CAP });
          const w = await heldAfterDangerAlert(app);
          const holdPushes = (await pushesOf(w.incidentId, HOLD_TITLE)).map(staleOf);
          await endHold(w, app);
          expect((await failInDlq(app, holdPushes)).map(outcomeOf)).toEqual(["STALE_HELD", "STALE_HELD"]);
          expect(await callsOf(w.incidentId)).toHaveLength(0);
          expect(await dlqResultsOf(holdPushes)).toEqual(["STALE_HELD", "STALE_HELD"]);
          await frames(w, 0, "LYING");
          expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
          await tick();
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
          expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
        });

        it("감지된 지 resume_limit_hour를 넘긴 사건은 311번 조건을 만족해도 119 없이 1·2차 담당자에게 INCIDENT_NOT_RESUMED, 운영에 INCIDENT_STALE_24H를 한 번 보내고, DLQ 운영 알림(STALE_HELD)은 그대로 보낸다 (F-ESC-08 4번)", async () => {
          const app = worker({ alert: NO_SYSTEM_CAP });
          const w = await heldAfterDangerAlert(app);
          const holdPushes = (await pushesOf(w.incidentId, HOLD_TITLE)).map(staleOf);
          await endHoldAndRecheck(w, app);
          await ageOverResumeLimit(w);
          const { deps, alerts } = dlqWithAlerts(app);
          const outcomes = [];
          for (const message of holdPushes) {
            outcomes.push(await processDlqMessage(deps, received(message)));
          }
          expect(outcomes.map(outcomeOf)).toEqual(["STALE_HELD", "STALE_HELD"]);
          expect(await callsOf(w.incidentId)).toHaveLength(0);
          expect(app.mock119.sent).toHaveLength(0);
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: null, timerDueAt: null });
          expect((await notResumedOf(w)).map((n) => n.userId).sort()).toEqual([w.first, w.second].sort());
          expect(alerts.filter((a) => a.kind === "INCIDENT_STALE_24H")).toEqual([expect.objectContaining({ subjectId: w.incidentId, stage: 2 })]);
          expect(handledReasons(alerts)).toEqual(["STALE_HELD", "STALE_HELD"]);
          expect(await dlqResultsOf(holdPushes)).toEqual(["STALE_HELD", "STALE_HELD"]);

          // 같은 메시지가 다시 와도(지우기 실패 등) 알림이 늘지 않습니다.
          expect(outcomeOf(await processDlqMessage(deps, received(holdPushes[1]!)))).toBe("DUPLICATE");
          expect(await notResumedOf(w)).toHaveLength(2);
          expect(alerts.filter((a) => a.kind === "INCIDENT_STALE_24H")).toHaveLength(1);
        });

        it("감지된 지 resume_limit_hour를 넘긴 사건이라도 311번을 만족하지 않으면 F-ESC-08 4번 알림이 없고 STALE_HELD로 남는다(DLQ 운영 알림은 보냄)", async () => {
          const app = worker({ alert: NO_SYSTEM_CAP });
          const w = await heldAfterDangerAlert(app, { receivedBy: "first" });
          const holdPushes = (await pushesOf(w.incidentId, HOLD_TITLE)).map(staleOf);
          await endHoldAndRecheck(w, app);
          await ageOverResumeLimit(w);
          const { deps, alerts } = dlqWithAlerts(app);
          const outcomes = [];
          for (const message of holdPushes) {
            outcomes.push(await processDlqMessage(deps, received(message)));
          }
          expect(outcomes.map(outcomeOf)).toEqual(["STALE_HELD", "STALE_HELD"]);
          expect(await callsOf(w.incidentId)).toHaveLength(0);
          expect(await notResumedOf(w)).toHaveLength(0);
          expect(alerts.filter((a) => a.kind === "INCIDENT_STALE_24H")).toHaveLength(0);
          expect(handledReasons(alerts)).toEqual(["STALE_HELD", "STALE_HELD"]);
        });

        it("마지막 늦은 보류 알림 실패를 DLQ 처리기 2대가 동시에 처리해도 119 접수 기록은 1건이다", async () => {
          const app = worker({ alert: NO_SYSTEM_CAP });
          const w = await heldAfterDangerAlert(app);
          const [first, last] = (await pushesOf(w.incidentId, HOLD_TITLE)).map(staleOf);
          await endHoldAndRecheck(w, app);
          expect((await failInDlq(app, [first!])).map(outcomeOf)).toEqual(["STALE_HELD"]);
          const [a, b] = await Promise.all([processDlqMessage(dlqLikeMain(app), received(last!)), processDlqMessage(dlqLikeMain(app), received(last!))]);
          expect([outcomeOf(a), outcomeOf(b)].sort()).toEqual(["DUPLICATE", "ESCALATED_119"]);
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
          expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
          expect(app.mock119.sent).toHaveLength(1);
        });

        it("늦은 보류 알림 두 건(워커가 둘 다 FAILED로 남김)을 DLQ 처리기 2대가 동시에 처리해도 119 접수 기록은 1건이다", async () => {
          const app = worker({ alert: NO_SYSTEM_CAP });
          const w = await heldAfterDangerAlert(app);
          const holdPushes = (await pushesOf(w.incidentId, HOLD_TITLE)).map(staleOf);
          await endHoldAndRecheck(w, app);
          for (const p of holdPushes) {
            if (p.type === "PUSH_SEND") {
              await env.db.update(notifications).set({ status: "FAILED" }).where(eq(notifications.id, p.payload.notificationId));
            }
          }
          const outcomes = await Promise.all(holdPushes.map((p) => processDlqMessage(dlqLikeMain(app), received(p))));
          expect(outcomes.map(outcomeOf).filter((r) => r === "ESCALATED_119")).toHaveLength(1);
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
          expect((await callsOf(w.incidentId)).map((c) => c.trigger)).toEqual(["PUSH_FAILED"]);
          expect(app.mock119.sent).toHaveLength(1);
        });

        it("감지 24시간이 넘은 사건의 늦은 보류 알림 두 건을 DLQ 처리기 2대가 동시에 처리해도 119가 없고 F-ESC-08 4번 알림은 한 번이다", async () => {
          const app = worker({ alert: NO_SYSTEM_CAP });
          const w = await heldAfterDangerAlert(app);
          const holdPushes = (await pushesOf(w.incidentId, HOLD_TITLE)).map(staleOf);
          await endHoldAndRecheck(w, app);
          await ageOverResumeLimit(w);
          for (const p of holdPushes) {
            if (p.type === "PUSH_SEND") {
              await env.db.update(notifications).set({ status: "FAILED" }).where(eq(notifications.id, p.payload.notificationId));
            }
          }
          const one = dlqWithAlerts(app);
          const two = dlqWithAlerts(app);
          const outcomes = await Promise.all([
            processDlqMessage(one.deps, received(holdPushes[0]!)),
            processDlqMessage(two.deps, received(holdPushes[1]!)),
            processDlqMessage(two.deps, received(holdPushes[1]!)),
          ]);
          expect(outcomes.map(outcomeOf).sort()).toEqual(["DUPLICATE", "STALE_HELD", "STALE_HELD"]);
          expect(await callsOf(w.incidentId)).toHaveLength(0);
          expect(await notResumedOf(w)).toHaveLength(2);
          expect([...one.alerts, ...two.alerts].filter((a) => a.kind === "INCIDENT_STALE_24H")).toHaveLength(1);
          expect(handledReasons([...one.alerts, ...two.alerts])).toEqual(["STALE_HELD", "STALE_HELD"]);
        });
      });
    });
  });

  describe("시스템 전체 상한 (할 일 4, 완료 조건 5)", () => {
    it("10분 안에 6번째 자동 신고는 미뤄지고(CAP_DEFERRED) 운영 알림이 가며, CAP_DEFERRED 처리기를 부르면 재확인부터 다시 한다", async () => {
      // 다른 시험이 만든 접수 기록을 10분 밖으로 옮기고(시험 DB에서만), 다른 대상자들의 자동 신고 5건을 지금 시각으로 둡니다.
      await env.db.execute(sql`UPDATE emergency_calls SET created_at = created_at - interval '11 minutes'`);
      const others = await world();
      await seedCalls(others.recipientId, config.alert.system_call_max_count);
      const w = await world();
      const app = worker();
      await startRecheck(w, app);
      await frames(w, 0, "LYING");

      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      const deferred = await incidentOf(w.incidentId);
      expect(deferred).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "CAP_DEFERRED", callHoldReason: null });
      expect(await callsOf(w.incidentId)).toHaveLength(0);
      expect(app.mock119.sent).toHaveLength(0);
      expect(app.opsTransport.sent.filter((t) => t.includes("SYSTEM_CAP_DEFERRED"))).toHaveLength(1);
      // 사람에게 가는 알림을 멈추거나 재알림을 반복하지 않습니다(새 알림 없음).
      expect(await notesOf(w.incidentId)).toHaveLength(0);

      // 주기 점검(#107)이 부를 처리기를 직접 부릅니다: 재확인부터 다시.
      const result = await env.outbox.transaction((ctx) => runEscalationPhase(ctx, app.registry, { incidentId: w.incidentId }));
      expect(result).toMatchObject({ kind: "ADVANCED", phase: "CAP_DEFERRED" });
      if (result.kind === "ADVANCED") {
        await result.afterCommit?.();
      }
      await tick();
      const restarted = await incidentOf(w.incidentId);
      expect(restarted).toMatchObject({ timerPhase: "RECHECK", recheckResult: null });
      expect(restarted.recheckRequestId).not.toBe(deferred.recheckRequestId);
      expect(commands().at(-1)?.payload.recheckRequestId).toBe(restarted.recheckRequestId);
      // 처음 재확인, 위험 지속 때 넣은 안전 타이머(미뤄져 지난 타이머가 됨), 다시 시작한 재확인
      expect(await timers(w.incidentId, "RECHECK")).toHaveLength(3);

      // 상한이 풀린 뒤(10분이 지남) 재확인이 위험 지속이면 119가 나갑니다.
      await env.db.execute(sql`UPDATE emergency_calls SET created_at = created_at - interval '11 minutes'`);
      await frames(w, 0, "LYING");
      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
    });
  });

  describe("늦게 도착한 낙상 기록의 재확인 (지킬 것, 완료 조건 7)", () => {
    /** #100이 만든 늦은 기록 사건에 재확인을 시작합니다(API가 사건을 만드는 트랜잭션에서 하는 것과 같음). */
    async function lateWorld(app: ReturnType<typeof worker>) {
      const w = await world({ late: true });
      const incident = await incidentOf(w.incidentId);
      const now = new Date((await env.tmp.pool.query<{ now: Date }>("SELECT now() AS now")).rows[0]!.now);
      const started = await env.outbox.transaction((ctx) =>
        beginRecheck(ctx, { alert: config.alert, requester: app.requester }, incident, now, { condition: eq(incidents.status, "NOTIFYING_1ST"), isRetry: false }),
      );
      await started!.afterCommit();
      await tick();
      return w;
    }

    it("재확인이 누움이면 그 사건에 1차 알림·확인 타이머·보호자 알림이 들어가 1차부터 시작된다", async () => {
      const app = worker({ alert: NO_SYSTEM_CAP });
      const w = await lateWorld(app);
      const [timer] = await timers(w.incidentId, "RECHECK");
      expect(timer!.message.idempotencyKey).toBe(`ESCALATION_TIMER:${w.incidentId}:1:RECHECK`);
      expect(commands()).toHaveLength(1);
      await frames(w, 0, "LYING");

      expect(await app.process(timer!.message)).toBe("PROCESSED");
      const incident = await incidentOf(w.incidentId);
      expect(incident).toMatchObject({ status: "NOTIFYING_1ST", currentStep: 1, timerPhase: "READ", recheckResult: "DANGER_PERSISTS" });
      expect(incident.timerDueAt!.getTime() - incident.stepEnteredAt!.getTime()).toBe(config.alert.read_timeout_sec * 1000);
      const notes = await notesOf(w.incidentId);
      expect(notes.map((n) => [n.userId, n.type, n.step])).toEqual(
        expect.arrayContaining([
          [w.first, "INCIDENT_STEP", 1],
          [w.guardian, "INCIDENT_GUARDIAN", null],
        ]),
      );
      expect(notes.find((n) => n.userId === w.first)?.body).toContain("안방");
      expect(await timers(w.incidentId, "READ")).toEqual([expect.objectContaining({ delaySec: config.alert.read_timeout_sec })]);
      expect((await eventsOf(w.incidentId)).map((e) => e.kind)).toEqual(["RECHECK", "STEP_CHANGED"]);
      expect(await callsOf(w.incidentId)).toHaveLength(0);
    });

    it("재확인 좌표가 없어도(판정 불가) 1차부터 시작된다", async () => {
      const app = worker({ alert: NO_SYSTEM_CAP });
      const w = await lateWorld(app);
      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_1ST", currentStep: 1, recheckResult: "UNKNOWN" });
    });

    it("재확인이 앉음이면 알림 없이 DISMISSED(종료 수단 SCREEN_ONLY, 조치한 사람 없음)로 끝나고 RECHECK 결과가 이력에 남는다", async () => {
      const app = worker({ alert: NO_SYSTEM_CAP });
      const w = await lateWorld(app);
      await frames(w, 0, "SITTING", { fromSecAgo: config.alert.recovery_hold_sec + 1 });

      expect(await app.process(await lastTimer(w.incidentId, "RECHECK"))).toBe("PROCESSED");
      const incident = await incidentOf(w.incidentId);
      expect(incident).toMatchObject({ status: "DISMISSED", closeMethod: "SCREEN_ONLY", closedBy: null, recheckResult: "RECOVERED", timerPhase: null });
      expect(incident.closedAt).not.toBeNull();
      expect(await notesOf(w.incidentId)).toHaveLength(0);
      expect(await timers(w.incidentId, "READ")).toHaveLength(0);
      expect((await eventsOf(w.incidentId)).map((e) => [e.kind, (e.detail as { result?: string }).result])).toEqual([["RECHECK", "RECOVERED"]]);
      expect(await queued(w.incidentId, "INCIDENT_CLOSED")).toHaveLength(1);
    });
  });

  it("도움 요청 사건 등 재확인 대상이 아닌 사건은 RECHECK 처리기가 바꾸지 않는다", async () => {
    const w = await world();
    const app = worker({ alert: NO_SYSTEM_CAP });
    await env.db.update(incidents).set({ status: "ESCALATED_119", timerPhase: "RECHECK", timerDueAt: new Date(Date.now() - 1000) }).where(and(eq(incidents.id, w.incidentId)));
    const result = await env.outbox.transaction((ctx) => runEscalationPhase(ctx, app.registry, { incidentId: w.incidentId }));
    expect(result).toMatchObject({ kind: "NO_CHANGE", reason: "NOT_IN_STEP" });
  });
});
