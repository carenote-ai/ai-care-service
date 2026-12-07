import { randomUUID } from "node:crypto";
import { idempotencyKey, type QueueMessage, type Step } from "@ai-care/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { createChainStepGuard } from "./chain-guard.js";
import { createEnvelope } from "./envelope.js";
import { setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "./test-env.js";
import { createRecipient, createUser } from "./test-fixtures.js";

// 체인 단계 발송 확인이 1차 담당자 앞 `step` 2 알림을 보내는 것은 119 보류의 1·2차 동시 알림일 때뿐입니다(#105 독립 검토 minor 5번).
// 보류가 없는 사건에서 1·2차가 서로 바뀌면 예전 2차(지금 1차) 앞으로 남은 2차 알림은 #103 할 일 8대로 보내지 않습니다.

const { incidents, notifications, recipientAssignments } = schema;

describe.skipIf(!TEST_DB_URL)("체인 단계 발송 확인과 119 보류의 1·2차 동시 알림 (#105)", () => {
  let env: QueueTestEnv;

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });

  /** 1차 `first`, 2차 `second`가 배정된 대상자의 2단계 사건. `isHeld`면 119 보류에 들어간 사건입니다. */
  async function world(options: { isHeld: boolean }) {
    const { agency, user: first } = await createUser(env.db);
    const { user: second } = await createUser(env.db);
    const { user: outsider } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    await env.db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient.id, userId: second.id, alertPriority: 2 },
    ]);
    const [incident] = await env.db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261207-${randomUUID().slice(0, 8)}`,
        recipientId: recipient.id,
        type: "FALL",
        status: "NOTIFYING_2ND",
        escalationMode: "CHAIN",
        isTest: true,
        traceId: `trace-${randomUUID()}`,
        sourceEventId: randomUUID(),
        detectedAt: new Date(),
        receivedAt: new Date(),
        currentStep: 2,
        timerPhase: options.isHeld ? "CALL_HOLD" : "READ",
        timerDueAt: new Date(Date.now() + 60_000),
        ...(options.isHeld ? { callHoldReason: "DAILY_CAP" as const } : {}),
      })
      .returning();
    return { incidentId: incident!.id, recipientId: recipient.id, first: first.id, second: second.id, outsider: outsider.id };
  }

  /** `userId` 앞 단계 알림 한 건과 그 발송 메시지 */
  async function pushTo(incidentId: string, recipientId: string, userId: string, step: Step): Promise<QueueMessage> {
    const [note] = await env.db
      .insert(notifications)
      .values({ userId, incidentId, recipientId, type: "INCIDENT_STEP", channel: "EMERGENCY", step, status: "QUEUED", title: "시험", body: "시험" })
      .returning({ id: notifications.id });
    return createEnvelope({
      type: "PUSH_SEND",
      idempotencyKey: idempotencyKey.pushSend(note!.id),
      traceId: "trace",
      incidentId,
      payload: { notificationId: note!.id, step, target: "ASSIGNEE" },
    });
  }

  it("보류가 없는 사건에서 지금 1차(예전 2차) 앞으로 남은 2차 알림은 보내지 않는다(#103 할 일 8)", async () => {
    const w = await world({ isHeld: false });
    const guard = createChainStepGuard(env.db);
    expect(await guard(await pushTo(w.incidentId, w.recipientId, w.first, 2))).toBe(false);
    // 지금 2차 앞 2차 알림은 보낸다
    expect(await guard(await pushTo(w.incidentId, w.recipientId, w.second, 2))).toBe(true);
  });

  it("119 보류에 들어간 사건이면 1차 앞 2차(동시) 알림을 보낸다", async () => {
    const w = await world({ isHeld: true });
    const guard = createChainStepGuard(env.db);
    expect(await guard(await pushTo(w.incidentId, w.recipientId, w.first, 2))).toBe(true);
    expect(await guard(await pushTo(w.incidentId, w.recipientId, w.second, 2))).toBe(true);
  });

  it("보류 중이어도 배정이 없는 사람 앞 2차 알림과, 지금 2차 앞 1차 알림은 보내지 않는다", async () => {
    const w = await world({ isHeld: true });
    const guard = createChainStepGuard(env.db);
    expect(await guard(await pushTo(w.incidentId, w.recipientId, w.outsider, 2))).toBe(false);
    expect(await guard(await pushTo(w.incidentId, w.recipientId, w.second, 1))).toBe(false);
  });
});
