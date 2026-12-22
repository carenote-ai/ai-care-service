import { randomBytes, randomUUID } from "node:crypto";
import type { EmergencyCallTrigger, IncidentStatus } from "@ai-care/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuditLog, type AuditLog } from "../audit/log.js";
import { createFieldCipher } from "../crypto/field-cipher.js";
import { createAuditStore } from "../db/audit-store.js";
import * as schema from "../db/schema/index.js";
import { createLogger } from "../logger.js";
import { createPgDedupe } from "../ops-alert/dedupe.js";
import { createOpsAlerter } from "../ops-alert/send.js";
import { FakeOpsAlertTransport } from "../ops-alert/transport.js";
import type { QueueMessage } from "@ai-care/contracts";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createPushToken, createRecipient, createUser } from "../queue/test-fixtures.js";
import { createDiscordMock119Transport, FakeMock119Transport, type FakeMock119Step, type Mock119SendResult, type Mock119Transport } from "./webhook.js";
import { createEmergencyCall, emergencyCallPolicyFromConfig, listUnacceptedEmergencyCalls, worstCaseCallSec, type EmergencyCallGate } from "./report.js";
import { createTimerScheduleFailureHook } from "../escalation/schedule-failure.js";
import { enqueueEscalationTimer, readTimerDueAt } from "../escalation/timers.js";

// 이슈 #104 완료 조건 7개와 개발 작업 가이드 5-4의 119 관련 시나리오를 실제 PostgreSQL로 확인합니다.
// 가짜 웹훅(콘솔 로그, 5xx·429·제한시간 초과를 낼 수 있음)만 쓰고 실제 Discord로는 보내지 않습니다. 22초짜리 재시도는 가짜 시계로 돌립니다.

const { emergencyCalls, guardians, incidentActions, incidentEvents, incidents, notifications, outboxMessages, recipientAssignments, auditLogs, recipients } = schema;
const POLICY = emergencyCallPolicyFromConfig(config);
const ADDRESS_DETAIL = "서울특별시 종로구 시험로 12길 301호";
const RECIPIENT_NAME = "시험대상 김순자";
// 이 값은 시험용 가짜 주소입니다. 실제 Discord 주소가 아닙니다. (비밀값 검사기가 오탐하지 않게 조각을 이어 만듭니다.)
const SECRET_URL = ["https://discord.com", "api", "webhooks", "555000111", "FAKE-TEST-119-SECRET"].join("/");

describe("긴급 큐 가시성과 호출 시간 (할 일 3, 완료 조건 3)", () => {
  it("모두 실패해도 5 + 2 + 5 + 5 + 5 = 22초이고 긴급 큐 가시성 30초보다 짧다", () => {
    expect(POLICY).toMatchObject({ attempts: 3, delaysSec: [2, 5], timeoutSec: 5, visibilitySec: 30 });
    expect(worstCaseCallSec(POLICY)).toBe(22);
  });
});

describe.skipIf(!TEST_DB_URL)("119 접수 공통 함수 (#104)", () => {
  let env: QueueTestEnv;
  let lines: string[];
  let virtualMs: number;
  let sleeps: number[];
  let opsTransport: FakeOpsAlertTransport;
  const key = randomBytes(32);
  const workerCipher = createFieldCipher({ kind: "local", service: "worker", key });
  const apiCipher = createFieldCipher({ kind: "local", service: "api", key });

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(() => {
    lines = [];
    virtualMs = 0;
    sleeps = [];
  });

  const logger = () => createLogger({ service: "test", write: (line) => lines.push(line) });
  /** 가짜 시계: 기다리면 시계만 앞으로 갑니다. */
  const clock = {
    nowMs: () => virtualMs,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      virtualMs += ms;
    },
  };
  /** 가짜 웹훅을 감싸 제한시간 초과는 5초, 그 밖의 응답은 0.1초가 걸린 것으로 칩니다. */
  const timed = (inner: Mock119Transport, seen: string[] = []): Mock119Transport => ({
    async send(content) {
      seen.push(content);
      const result = await inner.send(content);
      virtualMs += !result.ok && result.reason === "TIMEOUT" ? POLICY.timeoutSec * 1000 : 100;
      return result;
    },
  });

  function build(options: { transport?: Mock119Transport; audit?: AuditLog; gate?: EmergencyCallGate; cipher?: typeof workerCipher } = {}) {
    opsTransport = new FakeOpsAlertTransport(logger());
    const sendOpsAlert = createOpsAlerter({
      transport: opsTransport,
      dedupe: createPgDedupe(env.tmp.pool),
      logger: logger(),
      policy: { attempts: 1, delaysSec: [], timeoutSec: 1 },
    });
    const updates: { incidentId: string; status: string }[] = [];
    const fake = new FakeMock119Transport(logger());
    const emergency = createEmergencyCall({
      policy: POLICY,
      transport: options.transport ?? fake,
      cipher: options.cipher ?? workerCipher,
      audit: options.audit ?? createAuditLog({ store: createAuditStore(env.db) }),
      auditTimeoutMs: config.audit.fallback_save_timeout_sec * 1000,
      sendOpsAlert,
      logger: logger(),
      adminWebBaseUrl: "https://admin.example.test",
      notifyIncidentUpdated: async (input) => void updates.push({ incidentId: input.incidentId, status: input.status }),
      ...(options.gate ? { gate: options.gate } : {}),
      clock,
    });
    return { emergency, fake, updates };
  }

  interface World {
    incidentId: string;
    recipientId: string;
    first: string;
    second: string;
    guardian: string;
    traceId: string;
    displayNo: string;
  }

  /** 1·2차 담당자와 보호자가 있는 사건. 기본은 2차 진행 중(`NOTIFYING_2ND`)입니다. */
  async function world(status: IncidentStatus = "NOTIFYING_2ND", options: { type?: "FALL" | "HELP_REQUEST"; recheck?: "DANGER_PERSISTS" } = {}): Promise<World> {
    const { agency, user: first } = await createUser(env.db);
    const { user: second } = await createUser(env.db);
    const { user: guardian } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    await env.db
      .update(recipients)
      .set({ name: RECIPIENT_NAME, addressDetailEnc: await apiCipher.encrypt("address", ADDRESS_DETAIL), healthNotesEnc: await apiCipher.encrypt("health", "혈압약 복용 중") })
      .where(eq(recipients.id, recipient.id));
    await env.db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient.id, userId: second.id, alertPriority: 2 },
    ]);
    await env.db.insert(guardians).values({ recipientId: recipient.id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
    // 토큰이 없는 보호자에게는 `PUSH_SEND`를 만들지 않으므로(F-NTF-02, #562) 보호자 발송을 보는 이 시험에서는 토큰을 등록해 둡니다.
    await createPushToken(env.db, guardian.id);
    const traceId = `trace-${randomUUID()}`;
    const displayNo = `FALL-20261207-${randomUUID().slice(0, 8)}`;
    const detectedAt = new Date(Date.now() - 180_000);
    const [incident] = await env.db
      .insert(incidents)
      .values({
        displayNo,
        recipientId: recipient.id,
        type: options.type ?? "FALL",
        status,
        escalationMode: options.type === "HELP_REQUEST" ? "DIRECT_119" : "CHAIN",
        isTest: true,
        traceId,
        sourceEventId: randomUUID(),
        detectedAt,
        receivedAt: detectedAt,
        currentStep: 2,
        stepEnteredAt: detectedAt,
        timerPhase: status === "NOTIFYING_2ND" ? "RECHECK" : null,
        timerDueAt: status === "NOTIFYING_2ND" ? new Date(Date.now() + 30_000) : null,
        ...(options.recheck ? { recheckResult: options.recheck } : {}),
        ...(status === "RESOLVED" ? { closedAt: new Date() } : {}),
      })
      .returning();
    return { incidentId: incident!.id, recipientId: recipient.id, first: first.id, second: second.id, guardian: guardian.id, traceId, displayNo };
  }

  const incidentOf = async (id: string) => (await env.db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const callsOf = (incidentId: string) => env.db.select().from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId));
  const notesOf = (incidentId: string) => env.db.select().from(notifications).where(eq(notifications.incidentId, incidentId)).orderBy(asc(notifications.createdAt));
  const eventsOf = async (incidentId: string) => (await env.db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, incidentId)).orderBy(asc(incidentEvents.createdAt))).map((e) => e.kind);
  const pushesOf = async (incidentId: string) =>
    (await env.db.select().from(outboxMessages)).filter((row) => row.messageType === "PUSH_SEND" && (row.envelope as QueueMessage).incidentId === incidentId);
  const typesFor = async (incidentId: string, userId: string) => (await notesOf(incidentId)).filter((n) => n.userId === userId).map((n) => n.type);

  describe("처리 순서 2~5단계 (할 일 1, 완료 조건 1·2)", () => {
    it("두 번 불러도 접수 기록과 Discord 메시지가 1건이고, 상태는 ESCALATED_119로 한 번만 바뀐다", async () => {
      const w = await world();
      const { emergency, fake, updates } = build();
      const [a, b] = await Promise.all([
        emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "NO_RESPONSE" }),
        emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "NO_RESPONSE" }),
      ]);
      expect([a.kind, b.kind].sort()).toEqual(["ACCEPTED", "NO_CHANGE"]);
      const again = await emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "NO_RESPONSE" });
      expect(again).toMatchObject({ kind: "NO_CHANGE" });
      expect(await callsOf(w.incidentId)).toHaveLength(1);
      expect(fake.sent).toHaveLength(1);
      expect(fake.attemptCount).toBe(1);
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119", timerPhase: null, timerDueAt: null });
      expect(await eventsOf(w.incidentId)).toEqual(["ESCALATED_119", "CALL_ACCEPTED"]);
      expect(updates.map((u) => u.status)).toEqual(["ESCALATED_119", "ESCALATED_119"]);
      // 알림도 한 사람에게 한 번
      expect((await typesFor(w.incidentId, w.first)).filter((t) => t === "INCIDENT_ESCALATED_119")).toHaveLength(1);
    });

    it("접수 사유 다섯 가지가 구분돼 기록되고 메시지에도 구분돼 적힌다", async () => {
      const cases: { trigger: EmergencyCallTrigger; status: IncidentStatus; type?: "HELP_REQUEST" }[] = [
        { trigger: "NO_RESPONSE", status: "NOTIFYING_2ND" },
        { trigger: "PUSH_FAILED", status: "NOTIFYING_2ND" },
        { trigger: "UNOBSERVED", status: "NOTIFYING_2ND" },
        { trigger: "HELP_REQUEST", status: "ESCALATED_119", type: "HELP_REQUEST" },
        { trigger: "MANUAL", status: "RESOLVED" },
      ];
      const recorded: string[] = [];
      for (const c of cases) {
        const w = await world(c.status, c.type ? { type: c.type } : {});
        const { emergency, fake } = build();
        const isClosedAllowed = c.status === "RESOLVED";
        expect(await emergency.report(env.outbox, { incidentId: w.incidentId, trigger: c.trigger, ...(isClosedAllowed ? { isClosedAllowed } : {}) })).toMatchObject({ kind: "ACCEPTED" });
        const [call] = await callsOf(w.incidentId);
        recorded.push(call!.trigger);
        expect(fake.sent[0]).toContain(`(${c.trigger})`);
      }
      expect(recorded).toEqual(["NO_RESPONSE", "PUSH_FAILED", "UNOBSERVED", "HELP_REQUEST", "MANUAL"]);
    });

    it("닫힌 사건 접수를 허용한 RESOLVED 사건은 상태를 그대로 두고 3단계부터 한다(담당자 119, 출동 확인 끝의 119). 도움 요청은 허용 없이도 상태를 바꾸지 않는다(#291)", async () => {
      for (const [status, trigger, isClosedAllowed] of [
        ["RESOLVED", "NO_RESPONSE", true],
        ["RESOLVED", "MANUAL", true],
        ["ESCALATED_119", "HELP_REQUEST", false],
      ] as const) {
        const w = await world(status, status === "ESCALATED_119" ? { type: "HELP_REQUEST" } : {});
        const { emergency, fake } = build();
        expect(await emergency.report(env.outbox, { incidentId: w.incidentId, trigger, ...(isClosedAllowed ? { isClosedAllowed } : {}) })).toMatchObject({ kind: "ACCEPTED" });
        expect((await incidentOf(w.incidentId)).status).toBe(status);
        expect(fake.sent).toHaveLength(1);
        expect(await callsOf(w.incidentId)).toHaveLength(1);
      }
    });

    it("RESOLVED·DISMISSED 사건에 허용 없이 무응답·발송 실패·상태를 볼 수 없음으로 부르면 NO_CHANGE이고 접수 기록·웹훅 호출이 0건이며 사건은 그대로다(#291, #105 독립 검토 1번)", async () => {
      for (const status of ["RESOLVED", "DISMISSED"] as const) {
        for (const trigger of ["NO_RESPONSE", "PUSH_FAILED", "UNOBSERVED"] as const) {
          const w = await world(status);
          await env.db.update(incidents).set({ closeMethod: status === "RESOLVED" ? "VISIT" : "SCREEN_ONLY" }).where(eq(incidents.id, w.incidentId));
          const before = await incidentOf(w.incidentId);
          const { emergency, fake } = build();
          expect(await emergency.report(env.outbox, { incidentId: w.incidentId, trigger })).toEqual({ kind: "NO_CHANGE", reason: "CLOSED" });
          expect(await callsOf(w.incidentId)).toHaveLength(0);
          expect(fake.attemptCount).toBe(0);
          expect(await incidentOf(w.incidentId)).toMatchObject({ status: before.status, timerPhase: before.timerPhase, timerDueAt: before.timerDueAt });
        }
      }
    });

    it("담당자 요청(MANUAL)도 허용 없이 닫힌 사건에 부르면 접수하지 않고, 허용이 있어도 DISMISSED 사건은 접수하지 않는다(#291)", async () => {
      const resolved = await world("RESOLVED");
      const dismissed = await world("DISMISSED");
      const { emergency, fake } = build();
      expect(await emergency.report(env.outbox, { incidentId: resolved.incidentId, trigger: "MANUAL" })).toEqual({ kind: "NO_CHANGE", reason: "CLOSED" });
      for (const trigger of ["MANUAL", "NO_RESPONSE"] as const) {
        expect(await emergency.report(env.outbox, { incidentId: dismissed.incidentId, trigger, isClosedAllowed: true })).toEqual({ kind: "NO_CHANGE", reason: "CLOSED" });
      }
      expect(await callsOf(resolved.incidentId)).toHaveLength(0);
      expect(await callsOf(dismissed.incidentId)).toHaveLength(0);
      expect(fake.attemptCount).toBe(0);
    });

    it("부르는 쪽이 확인한 다음 동작(expectedPhase)이 잠근 뒤와 다르면 접수하지 않는다(#129)", async () => {
      const w = await world("NOTIFYING_2ND");
      const { emergency, fake } = build();

      expect(await emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "UNOBSERVED", expectedPhase: "UNOBSERVED" })).toEqual({ kind: "NO_CHANGE", reason: "NOT_IN_STEP" });
      expect(await callsOf(w.incidentId)).toHaveLength(0);
      expect(fake.attemptCount).toBe(0);
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "RECHECK" });
    });

    it("2차 진행 중이 아닌 사건(1차 진행 중 등)에 자동 전환을 부르면 아무것도 하지 않는다", async () => {
      const w = await world("NOTIFYING_1ST");
      const { emergency, fake } = build();
      expect(await emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "NO_RESPONSE" })).toEqual({ kind: "NO_CHANGE", reason: "NOT_IN_STEP" });
      expect(await callsOf(w.incidentId)).toHaveLength(0);
      expect(fake.attemptCount).toBe(0);
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_1ST" });
    });

    it("접수 응답의 메시지 ID가 accept_no에 저장되고, 그 뒤에야 1·2차와 보호자에게 알림이 간다", async () => {
      const w = await world();
      let notesWhenCalled = -1;
      const probe: Mock119Transport = {
        async send() {
          notesWhenCalled = (await notesOf(w.incidentId)).length;
          return { ok: true, messageId: "112233445566778899" } satisfies Mock119SendResult;
        },
      };
      const { emergency } = build({ transport: probe });
      expect(await emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "NO_RESPONSE" })).toMatchObject({ kind: "ACCEPTED", acceptNo: "112233445566778899" });
      // 접수 응답 전에는 "119 신고됨(모의)"이 하나도 만들어지지 않았다
      expect(notesWhenCalled).toBe(0);
      const [call] = await callsOf(w.incidentId);
      expect(call).toMatchObject({ acceptNo: "112233445566778899", result: "ACCEPTED", retryCount: 0, trigger: "NO_RESPONSE" });
      expect(call!.acceptedAt).not.toBeNull();
      expect(call!.sentAt).not.toBeNull();
      // 1·2차: 119 신고됨(모의). 무응답 경로의 보호자: "담당자 무응답" 1건만(G-61)
      const first = (await notesOf(w.incidentId)).filter((n) => n.userId === w.first);
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({ type: "INCIDENT_ESCALATED_119", channel: "EMERGENCY", status: "QUEUED" });
      expect(first[0]!.title).toContain("119 신고됨(모의)");
      // 무응답 경로의 본문은 사유별로 나눈 뒤에도 지금과 같다(#1095)
      expect(first[0]!.body).toBe("담당자 응답이 없어 119에 자동 신고했습니다.");
      expect(await typesFor(w.incidentId, w.second)).toEqual(["INCIDENT_ESCALATED_119"]);
      expect(await typesFor(w.incidentId, w.guardian)).toEqual(["INCIDENT_NO_RESPONSE"]);
      // 알림마다 긴급 큐 PUSH_SEND가 아웃박스에 들어갔다
      expect(await pushesOf(w.incidentId)).toHaveLength(3);
    });

    it("무응답이 아닌 경로의 보호자에게는 \"119 신고됨\"이 간다. 공유 알림을 끈 대상자의 보호자에게는 가지 않는다", async () => {
      const w = await world("NOTIFYING_2ND");
      const { emergency } = build();
      await emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "PUSH_FAILED" });
      expect(await typesFor(w.incidentId, w.guardian)).toEqual(["INCIDENT_ESCALATED_119"]);

      const off = await world("NOTIFYING_2ND");
      await env.db.update(recipients).set({ isGuardianAlertEnabled: false }).where(eq(recipients.id, off.recipientId));
      await build().emergency.report(env.outbox, { incidentId: off.incidentId, trigger: "NO_RESPONSE" });
      expect(await typesFor(off.incidentId, off.guardian)).toEqual([]);
      expect(await typesFor(off.incidentId, off.first)).toEqual(["INCIDENT_ESCALATED_119"]);
    });

    it("도움 요청 사건의 119 접수 뒤 담당자·보호자 알림 본문은 도움 요청 문구이고, 한 번 더 불러도 사람마다 한 번이다 (#1095)", async () => {
      const w = await world("ESCALATED_119", { type: "HELP_REQUEST" });
      const { emergency } = build();
      expect(await emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "HELP_REQUEST" })).toMatchObject({ kind: "ACCEPTED" });
      await emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "HELP_REQUEST" });
      const notes = (await notesOf(w.incidentId)).filter((n) => n.type === "INCIDENT_ESCALATED_119");
      expect(notes.map((n) => n.userId).sort()).toEqual([w.first, w.second, w.guardian].sort());
      for (const n of notes) {
        expect(n.body).toBe("대상자가 도움 요청 버튼을 눌러 119에 신고했습니다.");
        expect(n.body).not.toContain("응답이 없어");
      }
    });

    it("접수 사유마다 담당자 알림 본문이 F-ESC-01 표의 그 사유 줄이다 (#1095)", async () => {
      const cases: { trigger: EmergencyCallTrigger; status: IncidentStatus; body: string }[] = [
        { trigger: "NO_RESPONSE", status: "NOTIFYING_2ND", body: "담당자 응답이 없어 119에 자동 신고했습니다." },
        { trigger: "PUSH_FAILED", status: "NOTIFYING_2ND", body: "알림이 담당자에게 닿지 않아 119에 자동 신고했습니다." },
        { trigger: "UNOBSERVED", status: "NOTIFYING_2ND", body: "대상자 상태를 볼 수 없어 119에 자동 신고했습니다." },
        { trigger: "MANUAL", status: "RESOLVED", body: "담당자가 119에 신고했습니다." },
      ];
      for (const c of cases) {
        const w = await world(c.status);
        const isClosedAllowed = c.status === "RESOLVED";
        await build().emergency.report(env.outbox, { incidentId: w.incidentId, trigger: c.trigger, ...(isClosedAllowed ? { isClosedAllowed } : {}) });
        const [note] = (await notesOf(w.incidentId)).filter((n) => n.userId === w.first && n.type === "INCIDENT_ESCALATED_119");
        expect(note?.body).toBe(c.body);
      }
    });

    it("1단계(상한 확인) 자리가 보류하면 상태·기록·호출 모두 하지 않는다", async () => {
      const w = await world();
      const { emergency, fake } = build({ gate: async () => ({ proceed: false, reason: "TEST_HOLD" }) });
      expect(await emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "NO_RESPONSE" })).toEqual({ kind: "NO_CHANGE", reason: "HELD" });
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "RECHECK" });
      expect(await callsOf(w.incidentId)).toHaveLength(0);
      expect(fake.attemptCount).toBe(0);
    });

    it("재전송 횟수가 메시지에 적히고, 사건이 없으면 아무것도 하지 않는다", async () => {
      const { emergency } = build();
      expect(await emergency.report(env.outbox, { incidentId: randomUUID(), trigger: "NO_RESPONSE" })).toEqual({ kind: "NO_CHANGE", reason: "NOT_FOUND" });
      expect(await emergency.retryAcceptance(env.outbox, { incidentId: randomUUID() })).toEqual({ kind: "NO_CHANGE", reason: "NOT_FOUND" });
    });
  });

  describe("접수 실패 (할 일 3·4, 완료 조건 3·4·7)", () => {
    const failedAll = async (steps: FakeMock119Step[], rest: FakeMock119Step = "OK", trigger: EmergencyCallTrigger = "NO_RESPONSE") => {
      const w = await world();
      const seen: string[] = [];
      const fake = new FakeMock119Transport(logger(), steps, rest);
      const { emergency, updates } = build({ transport: timed(fake, seen) });
      const result = await emergency.report(env.outbox, { incidentId: w.incidentId, trigger });
      return { w, result, seen, fake, emergency, updates };
    };

    it("5xx를 3번 내면 2초·5초 뒤에 다시 보내고 22초 안에 끝난다. DLQ로 가지 않고 운영 알림 1번, ESCALATED_119, CALL_RETRY, EMERGENCY_CALL_FAILED", async () => {
      const { w, result, seen, updates } = await failedAll([], { status: 503 });
      expect(result).toEqual({ kind: "FAILED", incidentId: w.incidentId, reason: "HTTP_503", attempts: 3 });
      expect(seen).toHaveLength(3);
      expect(sleeps).toEqual([2000, 5000]);
      expect(virtualMs).toBeLessThan(30_000);
      // 사건·기록
      const incident = await incidentOf(w.incidentId);
      expect(incident).toMatchObject({ status: "ESCALATED_119", timerPhase: "CALL_RETRY" });
      expect(incident.timerDueAt).not.toBeNull();
      const [call] = await callsOf(w.incidentId);
      expect(call).toMatchObject({ result: "FAILED:HTTP_503", retryCount: 2, acceptedAt: null, acceptNo: null });
      expect(await eventsOf(w.incidentId)).toEqual(["ESCALATED_119", "CALL_FAILED"]);
      // 운영 알림 1번(운영 채널은 접수 채널과 다른 전달 수단)
      expect(opsTransport.sent).toHaveLength(1);
      expect(opsTransport.sent[0]).toContain("MOCK_119_CALL_FAILED");
      expect(opsTransport.sent[0]).toContain(w.incidentId);
      // 담당자와 보호자에게 접수 실패, "119 신고됨"은 없음
      for (const userId of [w.first, w.second, w.guardian]) {
        expect(await typesFor(w.incidentId, userId)).toEqual(["EMERGENCY_CALL_FAILED"]);
      }
      expect((await notesOf(w.incidentId)).some((n) => n.type === "INCIDENT_ESCALATED_119" || n.type === "INCIDENT_NO_RESPONSE")).toBe(false);
      // DLQ로 보내는 메시지가 없다: 만든 아웃박스는 푸시(접수 실패 알림)뿐이다
      expect((await env.db.select().from(outboxMessages)).filter((r) => (r.envelope as QueueMessage).incidentId === w.incidentId).every((r) => r.messageType === "PUSH_SEND")).toBe(true);
      expect(updates.at(-1)).toEqual({ incidentId: w.incidentId, status: "ESCALATED_119" });
    });

    it("제한시간 초과 3번도 정확히 22초(5 + 2 + 5 + 5 + 5)에 끝나고 30초 안이다", async () => {
      const { result } = await failedAll(["TIMEOUT", "TIMEOUT", "TIMEOUT"]);
      expect(result).toMatchObject({ kind: "FAILED", reason: "TIMEOUT", attempts: 3 });
      expect(virtualMs).toBe(22_000);
    });

    it("실패한 접수를 주기 점검이 다시 시도해 접수되면 그때 \"119 신고됨\"이 가고 다음 동작이 지워진다. 한 번 더 불러도 보내지 않는다", async () => {
      const { w, emergency, fake } = await failedAll([], { status: 500 });
      // 호출이 회복됨
      fake.setSteps([], "OK");
      const callBefore = (await callsOf(w.incidentId))[0]!;
      // 호출 중으로 보지 않게 하려고 시각을 가시성 밖으로 돌려 둠(주기 점검은 마감 뒤에 부름)
      await env.tmp.pool.query("UPDATE emergency_calls SET sent_at = now() - interval '40 seconds' WHERE id = $1", [callBefore.id]);
      const retried = await emergency.retryAcceptance(env.outbox, { incidentId: w.incidentId });
      expect(retried).toMatchObject({ kind: "ACCEPTED", attempts: 1 });
      expect(fake.sent[0]).toContain("재전송 횟수: 3");
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119", timerPhase: null, timerDueAt: null });
      expect((await callsOf(w.incidentId))[0]).toMatchObject({ result: "ACCEPTED", retryCount: 3 });
      expect(await typesFor(w.incidentId, w.first)).toEqual(["EMERGENCY_CALL_FAILED", "INCIDENT_ESCALATED_119"]);
      expect(await typesFor(w.incidentId, w.guardian)).toEqual(["EMERGENCY_CALL_FAILED", "INCIDENT_NO_RESPONSE"]);
      expect(await emergency.retryAcceptance(env.outbox, { incidentId: w.incidentId })).toEqual({ kind: "NO_CHANGE", reason: "ALREADY_ACCEPTED" });
      expect(fake.sent).toHaveLength(1);
    });

    it("접수 재시도가 또 실패해도 운영 알림과 접수 실패 알림은 다시 가지 않는다", async () => {
      const { w, emergency } = await failedAll([], { status: 500 });
      await env.tmp.pool.query("UPDATE emergency_calls SET sent_at = now() - interval '40 seconds' WHERE incident_id = $1", [w.incidentId]);
      expect(await emergency.retryAcceptance(env.outbox, { incidentId: w.incidentId })).toMatchObject({ kind: "FAILED" });
      expect(opsTransport.sent).toHaveLength(1);
      expect(await typesFor(w.incidentId, w.first)).toEqual(["EMERGENCY_CALL_FAILED"]);
      expect((await callsOf(w.incidentId))[0]!.retryCount).toBe(5);
    });

    it("다른 곳이 호출 중이면 접수 재시도는 보내지 않는다", async () => {
      const { w, emergency, fake } = await failedAll([], { status: 500 });
      const before = fake.attemptCount;
      expect(await emergency.retryAcceptance(env.outbox, { incidentId: w.incidentId })).toEqual({ kind: "NO_CHANGE", reason: "IN_FLIGHT" });
      expect(fake.attemptCount).toBe(before);
    });

    it("호출 도중 멈춘 뒤 다시 보내면 재전송 횟수가 이미 올라간 메시지와 겹치지 않고, 접수 기록은 사건당 1건이다(#305)", async () => {
      const w = await world();
      const firstSeen: string[] = [];
      const first = build({ transport: timed(new FakeMock119Transport(logger(), [], { status: 500 }), firstSeen) }).emergency;
      // 첫 메시지(횟수 0)가 올라간 뒤 다음 시도를 기다리다 프로세스가 멈춘 것으로 칩니다.
      const realSleep = clock.sleep;
      clock.sleep = async () => {
        throw new Error("프로세스가 멈춤");
      };
      try {
        await expect(first.report(env.outbox, { incidentId: w.incidentId, trigger: "NO_RESPONSE" })).rejects.toThrow();
      } finally {
        clock.sleep = realSleep;
      }
      expect(firstSeen).toHaveLength(1);
      expect(firstSeen[0]).toContain("재전송 횟수: 0");
      // 멈춘 호출이 정한 번호는 finalize를 거치지 않아도 이미 저장돼 있습니다.
      const [stalled] = await callsOf(w.incidentId);
      // 시도 3번(POLICY.attempts)의 끝 번호 2를 먼저 저장해 둡니다.
      expect(stalled!.retryCount).toBe(2);
      await env.tmp.pool.query("UPDATE emergency_calls SET sent_at = now() - interval '40 seconds' WHERE incident_id = $1", [w.incidentId]);
      const secondFake = new FakeMock119Transport(logger());
      const second = build({ transport: secondFake }).emergency;
      expect(await second.retryAcceptance(env.outbox, { incidentId: w.incidentId })).toMatchObject({ kind: "ACCEPTED", attempts: 1 });
      // 번호는 겹치지 않고, 건너뛰는 것은 허용합니다(같은 신고임은 사건 번호로 알아봅니다).
      const resentNo = Number(/재전송 횟수: (\d+)/.exec(secondFake.sent[0]!)![1]);
      expect(resentNo).toBe(3);
      const calls = await callsOf(w.incidentId);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ result: "ACCEPTED", retryCount: resentNo });
    });

    it.each([401, 403, 404])("%i는 재시도 없이 바로 실패로 처리된다", async (status) => {
      const { w, result, fake } = await failedAll([], { status });
      expect(result).toEqual({ kind: "FAILED", incidentId: w.incidentId, reason: `HTTP_${status}`, attempts: 1 });
      expect(fake.attemptCount).toBe(1);
      expect(sleeps).toEqual([]);
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119", timerPhase: "CALL_RETRY" });
      expect(opsTransport.sent).toHaveLength(1);
      expect(await typesFor(w.incidentId, w.first)).toEqual(["EMERGENCY_CALL_FAILED"]);
    });

    it("retry_after 40초인 429는 기다리지 않고 실패 경로로 간다(운영 알림, CALL_RETRY와 그 시각 뒤 마감, EMERGENCY_CALL_FAILED)", async () => {
      const { w, result, fake } = await failedAll([{ rateLimited: 40 }], "OK");
      expect(result).toEqual({ kind: "FAILED", incidentId: w.incidentId, reason: "RATE_LIMIT_EXCEEDS_WINDOW", attempts: 1 });
      expect(sleeps).toEqual([]);
      expect(fake.attemptCount).toBe(1);
      const incident = await incidentOf(w.incidentId);
      expect(incident).toMatchObject({ status: "ESCALATED_119", timerPhase: "CALL_RETRY" });
      // 마감은 알려 준 대기 시간(40초) 뒤
      const dueInSec = (incident.timerDueAt!.getTime() - Date.now()) / 1000;
      expect(dueInSec).toBeGreaterThan(30);
      expect(dueInSec).toBeLessThanOrEqual(41);
      expect(opsTransport.sent).toHaveLength(1);
      expect(await typesFor(w.incidentId, w.first)).toEqual(["EMERGENCY_CALL_FAILED"]);
      expect(await typesFor(w.incidentId, w.guardian)).toEqual(["EMERGENCY_CALL_FAILED"]);
    });

    it("retry_after가 남은 가시성 안이면 그만큼 기다렸다 다시 보내고 접수된다", async () => {
      const { w, result, fake } = await failedAll([{ rateLimited: 3 }], "OK");
      expect(result).toMatchObject({ kind: "ACCEPTED", attempts: 2 });
      expect(sleeps).toEqual([3000]);
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]).toContain("재전송 횟수: 1");
      expect(await typesFor(w.incidentId, w.first)).toEqual(["INCIDENT_ESCALATED_119"]);
    });

    it("이미 시간이 지난 뒤의 429는 남은 가시성(30초 − 지난 시간)과 견줘 기다리지 않는다", async () => {
      // 첫 시도가 제한시간 초과(5초) → 2초 쉼 → 429 retry_after 25초: 지난 7.1초, 남은 22.9초 < 25초
      const { result } = await failedAll(["TIMEOUT", { rateLimited: 25 }], "OK");
      expect(result).toMatchObject({ kind: "FAILED", reason: "RATE_LIMIT_EXCEEDS_WINDOW", attempts: 2 });
      expect(sleeps).toEqual([2000]);
    });

    it("접수 알림 전달 수단이 던져도 실패로 처리한다", async () => {
      const throwing: Mock119Transport = { send: () => Promise.reject(new Error(`boom ${SECRET_URL}`)) };
      const w = await world();
      const { emergency } = build({ transport: throwing });
      expect(await emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "NO_RESPONSE" })).toMatchObject({ kind: "FAILED", reason: "TRANSPORT_ERROR", attempts: 3 });
      expect(lines.join("\n")).not.toContain("FAKE-TEST-119-SECRET");
    });
  });

  describe("접수되지 않은 접수 기록 조회 (#292)", () => {
    /** 접수 기록만 넣습니다: 호출 전에 끊긴 상태(`sent_at`·`accepted_at` 없음)에서 `agoSec`초 전에 호출을 시작했다고 칩니다. */
    async function recordOnly(w: World, patch: { sentAgoSec?: number | null; accepted?: boolean } = {}) {
      const { sentAgoSec = null, accepted = false } = patch;
      await env.db.insert(emergencyCalls).values({
        incidentId: w.incidentId,
        trigger: "MANUAL",
        payloadEnc: "x",
        ...(sentAgoSec === null ? {} : { sentAt: sql`now() - make_interval(secs => ${sentAgoSec})` as unknown as Date }),
        ...(accepted ? { acceptedAt: new Date(), result: "ACCEPTED" } : {}),
      });
    }
    const idsOf = async () => new Set(await listUnacceptedEmergencyCalls(env.db, POLICY));
    /** 사건을 닫은 시각을 DB 시각 기준 `minutes`분 전(음수면 뒤)으로 둡니다. 접수 기록이 닫기 전·뒤 어느 쪽에 만들어졌는지 정합니다. */
    const closedAgo = (w: World, minutes: number) => env.tmp.pool.query("UPDATE incidents SET closed_at = now() - make_interval(mins => $2) WHERE id = $1", [w.incidentId, minutes]);
    /** 그 사건에 담당자(1차)의 조치 한 건 */
    const actedBy = (w: World, actionType: "CALL_119" | "ON_SITE" | "FALSE_ALARM") =>
      env.db.insert(incidentActions).values({ incidentId: w.incidentId, userId: w.first, actionType, clientRequestId: randomUUID(), actedAt: new Date() });

    it("RESOLVED 사건의 닫은 뒤 허용된 접수(담당자 CALL_119 조치가 있음, 닫은 뒤에 만든 기록)를 호출 전·시작한 지 오래됨 모두 돌려준다", async () => {
      // 담당자 119 신고: 조치가 있으면 기록 시각과 상관없이 대상(닫은 시각을 일부러 뒤로 둠)
      const manual = await world("RESOLVED");
      await closedAgo(manual, -1);
      await actedBy(manual, "CALL_119");
      await recordOnly(manual);
      // #135 출동 확인 끝의 119: 닫은 뒤에 만든 기록
      const dispatch = await world("RESOLVED");
      await closedAgo(dispatch, 1);
      await recordOnly(dispatch, { sentAgoSec: POLICY.visibilitySec + POLICY.timeoutSec + 5 });
      const ids = await idsOf();
      expect(ids.has(manual.incidentId)).toBe(true);
      expect(ids.has(dispatch.incidentId)).toBe(true);
    });

    it("닫히지 않은 사건(ESCALATED_119)의 기록은 돌려준다", async () => {
      const open = await world("ESCALATED_119");
      await recordOnly(open);
      expect((await idsOf()).has(open.incidentId)).toBe(true);
    });

    it.each(["ON_SITE", "FALSE_ALARM"] as const)(
      "자동 119 기록을 만든 뒤 %s로 닫은 RESOLVED 사건과 DISMISSED 사건은 돌려주지 않고, retryAcceptance()도 웹훅을 부르지 않는다(#292 독립 검토 important 1)",
      async (actionType) => {
        const closedByAction = await world("RESOLVED");
        await recordOnly(closedByAction, { sentAgoSec: 120 });
        await closedAgo(closedByAction, -1);
        await actedBy(closedByAction, actionType);
        const dismissed = await world("DISMISSED");
        await closedAgo(dismissed, 1);
        await recordOnly(dismissed, { sentAgoSec: 120 });
        const ids = await idsOf();
        expect(ids.has(closedByAction.incidentId)).toBe(false);
        expect(ids.has(dismissed.incidentId)).toBe(false);
        const { emergency, fake } = build();
        expect(await emergency.retryAcceptance(env.outbox, { incidentId: closedByAction.incidentId })).toEqual({ kind: "NO_CHANGE", reason: "CLOSED" });
        expect(await emergency.retryAcceptance(env.outbox, { incidentId: dismissed.incidentId })).toEqual({ kind: "NO_CHANGE", reason: "CLOSED" });
        expect(fake.attemptCount).toBe(0);
      },
    );

    it("접수된 기록과 호출 중(inFlightSec 안) 기록은 돌려주지 않는다", async () => {
      const accepted = await world("RESOLVED");
      const inFlight = await world("RESOLVED");
      await closedAgo(accepted, 1);
      await closedAgo(inFlight, 1);
      await recordOnly(accepted, { sentAgoSec: 120, accepted: true });
      await recordOnly(inFlight, { sentAgoSec: 5 });
      const ids = await idsOf();
      expect(ids.has(accepted.incidentId)).toBe(false);
      expect(ids.has(inFlight.incidentId)).toBe(false);
    });

    it("접수 기록이 없는 사건은 돌려주지 않고, 실패한 접수는 호출 중 시간이 지나면 돌려준다", async () => {
      const none = await world("RESOLVED");
      const failed = await world();
      const { emergency } = build({ transport: new FakeMock119Transport(logger(), [], { status: 500 }) });
      await emergency.report(env.outbox, { incidentId: failed.incidentId, trigger: "NO_RESPONSE" });
      expect((await idsOf()).has(failed.incidentId)).toBe(false);
      await env.tmp.pool.query("UPDATE emergency_calls SET sent_at = now() - interval '40 seconds' WHERE incident_id = $1", [failed.incidentId]);
      const ids = await idsOf();
      expect(ids.has(failed.incidentId)).toBe(true);
      expect(ids.has(none.incidentId)).toBe(false);
    });
  });

  describe("보안 (할 일 6, 완료 조건 5·6)", () => {
    it("Discord 메시지에 이름·주소·나이·성별·전화번호가 없고, payload_enc는 암호화돼 있어 복호화하면 신고 내용이 나온다", async () => {
      const w = await world("NOTIFYING_2ND", { recheck: "DANGER_PERSISTS" });
      const { emergency, fake } = build();
      await emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "NO_RESPONSE" });
      const message = fake.sent[0]!;
      for (const secret of [RECIPIENT_NAME, "김순자", ADDRESS_DETAIL, "종로구", "시험로", "301호", "테스트동", "010", "혈압약", "1940"]) {
        // 사건 번호와 사건 ID는 무작위 값이라 "010"·"1940"이 우연히 들어갈 수 있어 빼고 봅니다(#796).
        expect(message.replaceAll(w.displayNo, "").replaceAll(w.incidentId, "")).not.toContain(secret);
      }
      expect(message.length).toBeLessThanOrEqual(2000);
      expect(message).toContain(w.displayNo);
      expect(message).toContain(`https://admin.example.test/mock-119?incidentId=${w.incidentId}`);
      // 신고 내용은 암호화 저장
      const [call] = await callsOf(w.incidentId);
      expect(call!.payloadEnc!).toMatch(/^local:v1:/);
      expect(call!.payloadEnc!).not.toContain("김순자");
      await expect(workerCipher.decrypt("emergency_call", call!.payloadEnc!)).rejects.toThrow(); // 복호화는 API만
      const payload = JSON.parse(await apiCipher.decrypt("emergency_call", call!.payloadEnc!)) as Record<string, unknown>;
      expect(payload).toMatchObject({ name: RECIPIENT_NAME, gender: "F", address: { detail: ADDRESS_DETAIL }, situation: "낙상 의심, 무응답, 재확인 위험 지속" });
      expect(typeof payload.age).toBe("number");
      expect(JSON.stringify(payload)).not.toContain("혈압약");
    });

    it("재확인을 거치지 않은 경로에는 \"위험 지속\"을 적지 않는다", async () => {
      const w = await world("NOTIFYING_2ND");
      await build().emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "PUSH_FAILED" });
      const payload = JSON.parse(await apiCipher.decrypt("emergency_call", (await callsOf(w.incidentId))[0]!.payloadEnc!)) as { situation: string };
      expect(payload.situation).toBe("낙상 의심, 알림 발송 실패");
    });

    it("주소를 복호화하면 감사 로그가 주체 \"시스템\"으로 남고 detail에 개인정보가 없다", async () => {
      const w = await world();
      await build().emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "NO_RESPONSE" });
      const rows = await env.db.select().from(auditLogs).where(and(eq(auditLogs.targetId, w.incidentId), eq(auditLogs.action, "EMERGENCY_CALL_ADDRESS_DECRYPTED")));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actorType: "SYSTEM", actorId: null, targetType: "INCIDENT", result: "SUCCESS", traceId: w.traceId });
      expect(JSON.stringify(rows[0]!.detail)).not.toContain(ADDRESS_DETAIL);
    });

    it("감사 로그 저장이 실패해도 신고를 멈추지 않고 비상 기록을 남긴다", async () => {
      const w = await world();
      const failingAudit = createAuditLog({ store: { insertMany: () => Promise.reject(new Error("audit down")) } });
      const { emergency, fake } = build({ audit: failingAudit });
      expect(await emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "NO_RESPONSE" })).toMatchObject({ kind: "ACCEPTED" });
      expect(fake.sent).toHaveLength(1);
      expect(lines.some((l) => l.includes("AUDIT_FALLBACK") && l.includes(w.incidentId))).toBe(true);
      expect(lines.join("\n")).not.toContain(ADDRESS_DETAIL);
    });

    it("주소 복호화가 실패해도 신고를 멈추지 않고 주소 없이 신고한다", async () => {
      const w = await world();
      const otherKey = createFieldCipher({ kind: "local", service: "worker", key: randomBytes(32) });
      const { emergency, fake } = build({ cipher: { encrypt: workerCipher.encrypt, decrypt: otherKey.decrypt } });
      expect(await emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "NO_RESPONSE" })).toMatchObject({ kind: "ACCEPTED" });
      expect(fake.sent).toHaveLength(1);
      const payload = JSON.parse(await apiCipher.decrypt("emergency_call", (await callsOf(w.incidentId))[0]!.payloadEnc!)) as { address: { detail: string | null } };
      expect(payload.address.detail).toBeNull();
    });

    it("신고 내용 암호화가 실패해도 접수 기록이 사건당 1건 생기고 119(모의) 호출이 이어진다. payload_enc는 비고 사유 코드만 남으며 평문은 어디에도 없다(#306)", async () => {
      const w = await world();
      const { emergency, fake } = build({ cipher: { encrypt: () => Promise.reject(new Error(`kms down ${RECIPIENT_NAME} ${ADDRESS_DETAIL}`)), decrypt: workerCipher.decrypt } });
      expect(await emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "NO_RESPONSE" })).toMatchObject({ kind: "ACCEPTED" });
      expect(fake.sent).toHaveLength(1);
      const calls = await callsOf(w.incidentId);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ payloadEnc: null, payloadMissingReason: "ENCRYPT_FAILED" });
      expect(JSON.stringify(calls[0])).not.toContain(RECIPIENT_NAME);
      expect(JSON.stringify(calls[0])).not.toContain(ADDRESS_DETAIL);
      const [incident] = await env.db.select().from(incidents).where(eq(incidents.id, w.incidentId));
      expect(incident).toMatchObject({ status: "ESCALATED_119" });
      // 운영 알림은 한 번이고 사건 번호와 사유 코드만 있다. 이름·주소는 로그에도 없다.
      const alerts = opsTransport.sent.filter((m) => m.includes("EMERGENCY_CALL_PAYLOAD_MISSING"));
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toContain(w.incidentId);
      expect(alerts[0]).toContain("ENCRYPT_FAILED");
      expect(alerts[0]).not.toContain(RECIPIENT_NAME);
      expect(alerts[0]).not.toContain(ADDRESS_DETAIL);
      expect(fake.sent.join("\n")).not.toContain(RECIPIENT_NAME);
      expect(lines.join("\n")).not.toContain(RECIPIENT_NAME);
      expect(lines.join("\n")).not.toContain(ADDRESS_DETAIL);
    });

    it("웹훅 주소가 로그·DB·사건 이력·운영 알림에 없고, 밖으로 나가는 요청은 119 채널 웹훅 하나뿐이다", async () => {
      const requests: string[] = [];
      const transport = createDiscordMock119Transport({
        webhookUrl: SECRET_URL,
        timeoutSec: POLICY.timeoutSec,
        fetch: (url) => {
          requests.push(String(url));
          return Promise.resolve(new Response("{}", { status: 500 }));
        },
      });
      const w = await world();
      const { emergency } = build({ transport });
      expect(await emergency.report(env.outbox, { incidentId: w.incidentId, trigger: "NO_RESPONSE" })).toMatchObject({ kind: "FAILED", reason: "HTTP_500" });
      expect(requests).toHaveLength(3);
      expect(new Set(requests.map((r) => new URL(r).origin + new URL(r).pathname)).size).toBe(1);
      const everything = JSON.stringify({
        lines,
        calls: await callsOf(w.incidentId),
        events: await env.db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, w.incidentId)),
        notes: await notesOf(w.incidentId),
        ops: opsTransport.sent,
      });
      expect(everything).not.toContain("FAKE-TEST-119-SECRET");
      expect(everything).not.toContain("555000111");
    });
  });

  describe("2단계 타이머 예약 실패의 119 전환 (#103이 남긴 자리)", () => {
    it("2단계 예약이 정한 횟수만큼 발행에 실패하면 119 접수 공통 함수로 넘어가고, 한 번 더 실패해도 한 번만 접수된다", async () => {
      const w = await world("NOTIFYING_2ND");
      // 사건의 2단계 확인 타이머를 사건의 마감과 함께 등록한 상태로 만듭니다.
      const dueAt = readTimerDueAt(new Date(), config.alert);
      await env.db.update(incidents).set({ timerPhase: "READ", timerDueAt: dueAt, stepEnteredAt: new Date() }).where(eq(incidents.id, w.incidentId));
      const { emergency, fake } = build();
      const hook = createTimerScheduleFailureHook({
        config,
        logger: logger(),
        escalateTo119: (outbox, incident) => emergency.report(outbox, { incidentId: incident.id, trigger: "NO_RESPONSE" }),
      });
      await env.outbox.transaction((ctx) =>
        enqueueEscalationTimer(ctx, { incidentId: w.incidentId, traceId: w.traceId, step: 2, phase: "READ", dueAt, delaySec: config.alert.read_timeout_sec }),
      );
      const message = (await env.db.select().from(outboxMessages)).find((r) => r.messageType === "ESCALATION_TIMER" && (r.envelope as QueueMessage).incidentId === w.incidentId)!.envelope as QueueMessage;
      await hook.handle(message, env.outbox);
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "ESCALATED_119" });
      expect(await callsOf(w.incidentId)).toHaveLength(1);
      expect(fake.sent).toHaveLength(1);
      await hook.handle(message, env.outbox);
      expect(fake.sent).toHaveLength(1);
      expect(await callsOf(w.incidentId)).toHaveLength(1);
    });

    it("예약 실패를 확인한 뒤 119를 부르기 직전에 담당자가 현장 출동으로 조치하면(RESOLVED) 무응답 119가 나가지 않는다(#105 독립 검토 1번)", async () => {
      const w = await world("NOTIFYING_2ND");
      const dueAt = readTimerDueAt(new Date(), config.alert);
      await env.db.update(incidents).set({ timerPhase: "READ", timerDueAt: dueAt, stepEnteredAt: new Date() }).where(eq(incidents.id, w.incidentId));
      const { emergency, fake } = build();
      const hook = createTimerScheduleFailureHook({
        config,
        logger: logger(),
        escalateTo119: async (outbox, incident) => {
          // 조치 API(#108)의 현장 출동과 같은 갱신이 확인 트랜잭션과 119 사이에 커밋됩니다.
          await env.db
            .update(incidents)
            .set({ status: "RESOLVED", closeMethod: "VISIT", closedAt: new Date(), chainStoppedAt: new Date(), timerPhase: null, timerDueAt: null })
            .where(and(eq(incidents.id, incident.id), eq(incidents.status, "NOTIFYING_2ND")));
          return emergency.report(outbox, { incidentId: incident.id, trigger: "NO_RESPONSE" });
        },
      });
      await env.outbox.transaction((ctx) =>
        enqueueEscalationTimer(ctx, { incidentId: w.incidentId, traceId: w.traceId, step: 2, phase: "READ", dueAt, delaySec: config.alert.read_timeout_sec }),
      );
      const message = (await env.db.select().from(outboxMessages)).find((r) => r.messageType === "ESCALATION_TIMER" && (r.envelope as QueueMessage).incidentId === w.incidentId)!.envelope as QueueMessage;
      await hook.handle(message, env.outbox);
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "RESOLVED" });
      expect(await callsOf(w.incidentId)).toHaveLength(0);
      expect(fake.sent).toHaveLength(0);
    });
  });
});
