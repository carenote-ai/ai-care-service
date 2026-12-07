import { randomUUID } from "node:crypto";
import type { EscalationPhase, QueueMessage, Step } from "@ai-care/contracts";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { createLogger } from "../logger.js";
import { createEnvelope } from "../queue/envelope.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createRecipient, createUser } from "../queue/test-fixtures.js";
import { createTimerScheduleFailureHook, handleTimerScheduleFailure } from "./schedule-failure.js";
import { escalationTimerKey } from "./timers.js";

// 타이머 예약 실패의 넘김(명세 03 F-ESC-02 7번)은 확인·조치 타이머에만 겁니다(#105 독립 검토 minor 4번, 사용자 결정 2026-12-07).
// 재확인·119 보류 타이머는 재확인 없는 119를 내지 않고 재발송과 주기 점검(#107)에 맡깁니다. 늦게 도착한 기록의 재확인 타이머(단계 없음)도 같습니다.

const { incidents } = schema;

describe.skipIf(!TEST_DB_URL)("타이머 예약 실패의 넘김 범위 (#105)", () => {
  let env: QueueTestEnv;
  const lines: string[] = [];
  const logger = () => createLogger({ service: "test", write: (line) => lines.push(line) });

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });

  /** 지금 다음 동작이 `phase`이고 마감이 30초 뒤인 사건. `step`이 null이면 늦게 도착한 기록의 사건(`NOTIFYING_1ST`, 단계 없음)입니다. */
  async function incidentIn(phase: EscalationPhase, step: Step | null) {
    const { agency } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    const now = new Date((await env.tmp.pool.query<{ now: Date }>("SELECT now() AS now")).rows[0]!.now);
    const dueAt = new Date(now.getTime() + 30_000);
    const [row] = await env.db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261207-${randomUUID().slice(0, 8)}`,
        recipientId: recipient.id,
        type: "FALL",
        status: step === 2 ? "NOTIFYING_2ND" : "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        isTest: true,
        traceId: `trace-${randomUUID()}`,
        sourceEventId: randomUUID(),
        detectedAt: now,
        receivedAt: now,
        score: 85,
        currentStep: step,
        timerPhase: phase,
        timerDueAt: dueAt,
        ...(step === null ? { lateBySec: 700 } : {}),
        ...(phase === "CALL_HOLD" ? { callHoldReason: "DAILY_CAP" as const } : {}),
      })
      .returning();
    const timer: QueueMessage = createEnvelope({
      type: "ESCALATION_TIMER",
      idempotencyKey: escalationTimerKey(row!.id, step ?? 1, phase),
      traceId: row!.traceId,
      incidentId: row!.id,
      payload: { step: step ?? 1, phase, seq: 0, dueAt: dueAt.toISOString() },
    });
    return { incident: row!, timer };
  }

  function deps() {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        config,
        logger: logger(),
        escalateTo119: async (_outbox: unknown, incident: { id: string }) => {
          calls.push(incident.id);
          return { kind: "NO_CHANGE" as const };
        },
      },
    };
  }

  it("2단계 재확인 타이머와 119 보류 타이머의 예약 실패는 119로 넘기지 않고 사건을 그대로 둔다", async () => {
    for (const phase of ["RECHECK", "CALL_HOLD"] as const) {
      const { incident, timer } = await incidentIn(phase, 2);
      const { calls, deps: d } = deps();
      expect(await env.outbox.transaction((ctx) => handleTimerScheduleFailure(ctx, d, timer))).toBe("LEFT_FOR_RETRY");
      await createTimerScheduleFailureHook(d).handle(timer, env.outbox);
      expect(calls).toEqual([]);
      const [after] = await env.db.select().from(incidents).where(eq(incidents.id, incident.id));
      expect(after).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: phase, escalatedAt: null });
      expect(after!.timerDueAt).toEqual(incident.timerDueAt);
    }
  });

  it("늦게 도착한 기록의 재확인 타이머(단계 없음) 예약 실패도 무시하지 않고 같은 규칙으로 남긴다", async () => {
    const { incident, timer } = await incidentIn("RECHECK", null);
    const { calls, deps: d } = deps();
    expect(await env.outbox.transaction((ctx) => handleTimerScheduleFailure(ctx, d, timer))).toBe("LEFT_FOR_RETRY");
    expect(calls).toEqual([]);
    const [after] = await env.db.select().from(incidents).where(eq(incidents.id, incident.id));
    expect(after).toMatchObject({ status: "NOTIFYING_1ST", currentStep: null, timerPhase: "RECHECK" });
  });

  it("2단계 확인·조치 타이머의 예약 실패는 지금처럼 119로 넘긴다", async () => {
    for (const phase of ["READ", "ACTION"] as const) {
      const { incident, timer } = await incidentIn(phase, 2);
      const { calls, deps: d } = deps();
      expect(await env.outbox.transaction((ctx) => handleTimerScheduleFailure(ctx, d, timer))).toBe("NEEDS_119");
      await createTimerScheduleFailureHook(d).handle(timer, env.outbox);
      expect(calls).toEqual([incident.id]);
    }
  });

  it("지난 재확인 타이머(마감이 다름)의 예약 실패는 무시한다", async () => {
    const { timer } = await incidentIn("RECHECK", 2);
    const stale: QueueMessage =
      timer.type === "ESCALATION_TIMER" ? { ...timer, payload: { ...timer.payload, dueAt: new Date(Date.parse(timer.payload.dueAt) - 60_000).toISOString() } } : timer;
    const { deps: d } = deps();
    expect(await env.outbox.transaction((ctx) => handleTimerScheduleFailure(ctx, d, stale))).toBe("IGNORED");
  });
});
