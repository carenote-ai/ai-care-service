import type { QueueMessage } from "@ai-care/contracts";
import { eq } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";
import { incidents } from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import type { OutboxContext, PublishExhaustedHook } from "../queue/outbox.js";
import { isTimerCurrent, type IncidentRow, type PhaseHandlerResult } from "./phase-registry.js";
import { escalateToSecond } from "./step-timeout.js";
import { dbNow, STEP_STATUS } from "./timers.js";

// 타이머 예약이 계속 실패할 때 (명세 03 F-ESC-02 7번, 이슈 #103 할 일 5).
// 타이머 메시지를 큐에 넣는 것이 `alert.send_retry_count`번 연속 실패하면 1단계 예약은 2차로, 2단계 예약은 119로 넘깁니다.
// 횟수는 아웃박스 행(`publish_attempts`)에 세고, 발행기(#85, `createOutbox`)가 정한 횟수째 실패에서 이 함수를 부릅니다(풀스택 결정 2026-12-04).

/** 2단계 예약 실패의 119 전환. 119 접수 공통 함수(#104)가 생기면 그 함수를 넘깁니다. */
export type EscalateTo119OnScheduleFailure = (ctx: OutboxContext, incident: IncidentRow, now: Date) => Promise<PhaseHandlerResult>;

export interface TimerScheduleFailureDeps {
  config: Pick<DetectionConfig, "alert">;
  logger: Logger;
  /**
   * 2단계 타이머 예약이 계속 실패했을 때 부르는 119 전환(#104). 아직 없으면 넘기지 않고, 이 경우 로그만 남깁니다.
   * 그때도 사건의 마감 시각(`timer_due_at`)은 저장돼 있어 주기 점검(#107)이 마감을 보고 이어 갑니다.
   */
  escalateTo119?: EscalateTo119OnScheduleFailure;
}

export type TimerScheduleFailureOutcome = "ESCALATED_TO_SECOND" | "ESCALATED_TO_119" | "NO_119_HANDLER" | "IGNORED";

/**
 * 예약에 실패한 타이머가 지금 사건의 타이머일 때만 넘깁니다(그 사이 조치·다음 단계로 바뀌었으면 아무것도 하지 않음). 조건부 업데이트라 여러 곳이 불러도 한 번만 넘깁니다.
 */
export async function handleTimerScheduleFailure(ctx: OutboxContext, deps: TimerScheduleFailureDeps, message: QueueMessage): Promise<TimerScheduleFailureOutcome> {
  if (message.type !== "ESCALATION_TIMER" || message.incidentId === null) {
    return "IGNORED";
  }
  const { step, phase, dueAt } = message.payload;
  const [incident] = await ctx.tx.select().from(incidents).where(eq(incidents.id, message.incidentId)).for("update");
  if (!incident || incident.currentStep !== step || incident.status !== STEP_STATUS[step] || !isTimerCurrent(incident, { step, phase, dueAt: new Date(dueAt) })) {
    return "IGNORED";
  }
  const fields = { traceId: incident.traceId, incidentId: incident.id, step, phase };
  const now = await dbNow(ctx.tx);
  if (step === 1) {
    const result = await escalateToSecond(ctx, { alert: deps.config.alert, logger: deps.logger }, incident, now, "TIMER_SCHEDULE_FAILED");
    return result.kind === "ADVANCED" ? "ESCALATED_TO_SECOND" : "IGNORED";
  }
  if (!deps.escalateTo119) {
    deps.logger.error("2단계 타이머 예약이 계속 실패했지만 119 전환 함수(#104)가 없어 마감 시각과 주기 점검에 맡김", fields);
    return "NO_119_HANDLER";
  }
  const result = await deps.escalateTo119(ctx, incident, now);
  return result.kind === "ADVANCED" ? "ESCALATED_TO_119" : "IGNORED";
}

/** 아웃박스(`startOutboxRuntime`·`createOutbox`)에 넘기는 발행 실패 넘김. API·긴급 워커·DLQ 처리기가 같은 것을 씁니다. */
export function createTimerScheduleFailureHook(deps: TimerScheduleFailureDeps): PublishExhaustedHook {
  return {
    maxAttempts: deps.config.alert.send_retry_count,
    async handle(message, outbox) {
      if (message.type !== "ESCALATION_TIMER") {
        return;
      }
      const outcome = await outbox.transaction((ctx) => handleTimerScheduleFailure(ctx, deps, message));
      deps.logger.warn("타이머 예약 실패 처리", { traceId: message.traceId, ...(message.incidentId ? { incidentId: message.incidentId } : {}), outcome });
    },
  };
}
