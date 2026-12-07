import type { EscalationPhase, QueueMessage } from "@ai-care/contracts";
import { eq } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";
import { incidents } from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import type { Outbox, OutboxContext, PublishExhaustedHook } from "../queue/outbox.js";
import { isTimerCurrent } from "./phase-registry.js";
import { escalateToSecond } from "./step-timeout.js";
import { dbNow, STEP_STATUS } from "./timers.js";

// 타이머 예약이 계속 실패할 때 (명세 03 F-ESC-02 7번, 이슈 #103 할 일 5).
// 타이머 메시지를 큐에 넣는 것이 `alert.send_retry_count`번 연속 실패하면 1단계 예약은 2차로, 2단계 예약은 119로 넘깁니다.
// 횟수는 아웃박스 행(`publish_attempts`)에 세고, 발행기(#85, `createOutbox`)가 정한 횟수째 실패에서 이 함수를 부릅니다(풀스택 결정 2026-12-04).
// 이 규칙은 확인·조치 타이머(`READ`·`ACTION`)에만 겁니다. 재확인(`RECHECK`)·119 보류(`CALL_HOLD`) 같은 그 밖의 다음 동작은 119로 넘기지 않고
// 오류 로그만 남깁니다(#105 독립 검토 minor 4번, 사용자 결정 2026-12-07). 실패 판정은 몇 초 만에 나므로 넘기면 30초 재확인이 끝나기 전에
// 재확인 없이 119가 나가고 119 보류 5분도 건너뜁니다. 아웃박스 행은 남아 재발송이 계속 보내고, 마감 시각은 사건에 있어 주기 점검(#107)이 이어 갑니다.

/**
 * 2단계 예약 실패의 119 전환. 119 접수 공통 함수(`@ai-care/shared/emergency-call`의 `report`, #104)를 넘깁니다.
 * 119 호출은 최대 22초가 걸려 DB 잠금을 쥔 트랜잭션 안에서 부르지 않습니다. 사건을 확인한 트랜잭션이 끝난 뒤, 아웃박스를 받아 자기 트랜잭션으로 일합니다.
 */
export type EscalateTo119OnScheduleFailure = (outbox: Outbox, incident: { id: string }) => Promise<{ kind: string }>;

export interface TimerScheduleFailureDeps {
  config: Pick<DetectionConfig, "alert">;
  logger: Logger;
  /**
   * 2단계 타이머 예약이 계속 실패했을 때 부르는 119 전환(#104). 없으면(`_enc` 키 등 119 접수 설정이 없는 실행) 넘기지 않고 로그만 남깁니다.
   * 그때도 사건의 마감 시각(`timer_due_at`)은 저장돼 있어 주기 점검(#107)이 마감을 보고 이어 갑니다.
   */
  escalateTo119?: EscalateTo119OnScheduleFailure;
}

export type TimerScheduleFailureOutcome =
  | "ESCALATED_TO_SECOND"
  /** 2단계 예약 실패가 지금 사건의 타이머라 119로 넘겨야 함. 호출은 `createTimerScheduleFailureHook`이 트랜잭션 밖에서 합니다. */
  | "NEEDS_119"
  | "ESCALATED_TO_119"
  | "NO_119_HANDLER"
  /** 확인·조치 타이머가 아님(재확인·119 보류 등): 넘기지 않고 재발송과 주기 점검에 맡김 */
  | "LEFT_FOR_RETRY"
  | "IGNORED";

/** 예약 실패 때 다음 단계(1단계)·119(2단계)로 넘기는 다음 동작. 명세 F-ESC-02 7번은 확인·조치 타이머의 규칙입니다. */
const ESCALATING_PHASES: readonly EscalationPhase[] = ["READ", "ACTION"];

/**
 * 예약에 실패한 타이머가 지금 사건의 타이머일 때만 넘깁니다(그 사이 조치·다음 단계로 바뀌었으면 아무것도 하지 않음). 조건부 업데이트라 여러 곳이 불러도 한 번만 넘깁니다.
 */
export async function handleTimerScheduleFailure(ctx: OutboxContext, deps: TimerScheduleFailureDeps, message: QueueMessage): Promise<TimerScheduleFailureOutcome> {
  if (message.type !== "ESCALATION_TIMER" || message.incidentId === null) {
    return "IGNORED";
  }
  const { step, phase, dueAt } = message.payload;
  const [incident] = await ctx.tx.select().from(incidents).where(eq(incidents.id, message.incidentId)).for("update");
  if (!incident || !isTimerCurrent(incident, { step, phase, dueAt: new Date(dueAt) })) {
    return "IGNORED";
  }
  const fields = { traceId: incident.traceId, incidentId: incident.id, step, phase };
  if (!ESCALATING_PHASES.includes(phase)) {
    // 재확인·119 보류 등(늦게 도착한 기록의 재확인 포함): 재확인 없는 119를 내지 않습니다. 행은 재발송이 계속 보내고, 마감은 주기 점검이 봅니다.
    deps.logger.error("타이머 예약이 계속 실패했지만 확인·조치 타이머가 아니라 넘기지 않고 재발송과 주기 점검에 맡김", fields);
    return "LEFT_FOR_RETRY";
  }
  if (incident.currentStep !== step || incident.status !== STEP_STATUS[step]) {
    return "IGNORED";
  }
  const now = await dbNow(ctx.tx);
  if (step === 1) {
    const result = await escalateToSecond(ctx, { alert: deps.config.alert, logger: deps.logger }, incident, now, "TIMER_SCHEDULE_FAILED");
    return result.kind === "ADVANCED" ? "ESCALATED_TO_SECOND" : "IGNORED";
  }
  if (!deps.escalateTo119) {
    deps.logger.error("2단계 타이머 예약이 계속 실패했지만 119 전환 함수(#104)가 없어 마감 시각과 주기 점검에 맡김", fields);
    return "NO_119_HANDLER";
  }
  return "NEEDS_119";
}

/** 아웃박스(`startOutboxRuntime`·`createOutbox`)에 넘기는 발행 실패 넘김. API·긴급 워커·DLQ 처리기가 같은 것을 씁니다. */
export function createTimerScheduleFailureHook(deps: TimerScheduleFailureDeps): PublishExhaustedHook {
  return {
    maxAttempts: deps.config.alert.send_retry_count,
    async handle(message, outbox) {
      if (message.type !== "ESCALATION_TIMER") {
        return;
      }
      let outcome = await outbox.transaction((ctx) => handleTimerScheduleFailure(ctx, deps, message));
      if (outcome === "NEEDS_119" && deps.escalateTo119 && message.incidentId !== null) {
        // 사건 확인 트랜잭션은 끝났고, 119 접수 함수가 자기 트랜잭션에서 조건부 업데이트로 한 번만 넘깁니다.
        const result = await deps.escalateTo119(outbox, { id: message.incidentId });
        outcome = result.kind === "NO_CHANGE" ? "IGNORED" : "ESCALATED_TO_119";
      }
      deps.logger.warn("타이머 예약 실패 처리", { traceId: message.traceId, ...(message.incidentId ? { incidentId: message.incidentId } : {}), outcome });
    },
  };
}
