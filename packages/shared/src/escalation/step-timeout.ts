import type { EscalationPhase } from "@ai-care/contracts";
import { and, eq, inArray } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";
import { incidents, recipientAssignments, recipients } from "../db/schema/index.js";
import { recordIncidentEvent } from "../incident/incident-events.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { notifyGuardiansOfLyingChain, requestLyingCheck } from "./lying-check.js";
import { INCIDENT_NOTIFICATION_TYPES, renderIncidentNotification } from "../incident/notification-templates.js";
import type { Logger } from "../logger.js";
import type { OutboxContext } from "../queue/outbox.js";
import type { EscalationPhaseRegistry, IncidentRow, PhaseHandlerInput, PhaseHandlerResult } from "./phase-registry.js";
import { beginRecheck, type RecheckRequester } from "./recheck.js";
import { readTimerDueAt, scheduleReadTimer, STEP_STATUS } from "./timers.js";

// 확인(`READ`)·조치(`ACTION`) 타이머가 만료됐을 때의 처리 (명세 03 F-ESC-02 4·5번, 이슈 #103 할 일 4).
//   1단계 → 2차 전이: 조건부 업데이트 `NOTIFYING_1ST` → `NOTIFYING_2ND`, 같은 트랜잭션에서 2차 담당자 알림과 2차 확인 타이머.
//   2단계 → 재확인: 상태는 `NOTIFYING_2ND` 그대로, 재확인을 시작합니다(요청 번호, 다음 동작 `RECHECK`, 마감, 재확인 타이머. 판정 처리기는 #105 `createRecheckHandlers`).

export type StepTimeoutConfig = Pick<DetectionConfig["alert"], "read_timeout_sec" | "recheck_sec">;

export interface StepTimeoutDeps {
  alert: StepTimeoutConfig;
  logger: Logger;
  /** 재확인을 시작할 때 감지 기기에 요청을 보냅니다(#105). 없으면 DB 상태와 타이머만 저장합니다(요청이 없으면 판정은 "판정 불가"가 되어 다시 요청함). */
  requester?: RecheckRequester;
}

/** 사건 이력(`STEP_CHANGED`)에 남기는 넘긴 이유. */
/** `ABSENCE`: 1차 담당자가 부재라 1단계 시작과 함께 2차로 넘김(F-RCP-06, #194). */
export type StepChangeReason = "READ_TIMEOUT" | "ACTION_TIMEOUT" | "TIMER_SCHEDULE_FAILED" | "PUSH_FAILED" | "ABSENCE";

const REASON_OF_PHASE = { READ: "READ_TIMEOUT", ACTION: "ACTION_TIMEOUT" } as const satisfies Partial<Record<EscalationPhase, StepChangeReason>>;

/** 단계별 처리기 등록표에 넣을 `READ`·`ACTION` 처리기. */
export function createStepTimeoutHandlers(deps: StepTimeoutDeps): EscalationPhaseRegistry {
  const handle =
    (phase: keyof typeof REASON_OF_PHASE) =>
    async ({ ctx, incident, now }: PhaseHandlerInput): Promise<PhaseHandlerResult> => {
      const reason = REASON_OF_PHASE[phase];
      // 이미 조치됐거나(끝난 상태·회복 확인 대기·119) 단계가 맞지 않으면 버립니다.
      if (incident.currentStep === 1 && incident.status === STEP_STATUS[1]) {
        return escalateToSecond(ctx, deps, incident, now, reason);
      }
      if (incident.currentStep === 2 && incident.status === STEP_STATUS[2]) {
        return startRecheckAfterSecond(ctx, deps, incident, now, reason);
      }
      return { kind: "NO_CHANGE", reason: "NOT_IN_STEP" };
    };
  return { READ: handle("READ"), ACTION: handle("ACTION") };
}

/**
 * 1차 → 2차 전이. 타이머 만료(할 일 4)와 타이머 예약 실패(할 일 5)가 같은 함수를 씁니다. DLQ 처리기(#106)의 1차 발송 실패 전이도 이 함수를 쓸 수 있습니다.
 * 조건부 업데이트(`NOTIFYING_1ST`·1단계일 때만)로 바꾸고, 바뀐 행이 0이면 알림·타이머를 넣지 않습니다.
 * 같은 트랜잭션에서: 사건 이력 `STEP_CHANGED`, 2차 담당자 단계 알림(`INCIDENT_STEP`, `step` 2), 2차 확인 타이머(단계에 들어간 시각부터).
 * 2차 담당자는 이 시점의 배정에서 읽습니다. 배정이 바뀌었으면 새 2차에게 갑니다(할 일 8).
 */
export async function escalateToSecond(
  ctx: OutboxContext,
  deps: { alert: Pick<StepTimeoutConfig, "read_timeout_sec">; logger: Logger },
  incident: Pick<IncidentRow, "id" | "recipientId" | "traceId">,
  now: Date,
  reason: StepChangeReason,
): Promise<PhaseHandlerResult> {
  const { tx } = ctx;
  const changed = await tx
    .update(incidents)
    .set({ status: "NOTIFYING_2ND", currentStep: 2, stepEnteredAt: now, timerPhase: "READ", timerDueAt: readTimerDueAt(now, deps.alert) })
    .where(and(eq(incidents.id, incident.id), eq(incidents.status, "NOTIFYING_1ST"), eq(incidents.currentStep, 1)))
    .returning({ id: incidents.id, escalationMode: incidents.escalationMode, features: incidents.features, detectedAt: incidents.detectedAt, deviceSentAt: incidents.deviceSentAt, sourceDeviceId: incidents.sourceDeviceId });
  const [updated] = changed;
  if (!updated) {
    return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
  }
  await recordIncidentEvent(tx, { incidentId: incident.id, kind: "STEP_CHANGED", detail: { reason, fromStep: 1, toStep: 2 }, occurredAt: now });

  const [second] = await tx
    .select({ userId: recipientAssignments.userId })
    .from(recipientAssignments)
    .where(and(eq(recipientAssignments.recipientId, incident.recipientId), eq(recipientAssignments.alertPriority, 2)))
    .limit(1);
  if (second && updated.escalationMode === "CONFIRM_ONLY") {
    // 누움 확인 방식: 2차에게도 같은 누움 확인 요청을 보냅니다(F-INC-08 1번). 보호자·본인에게는 아직 보내지 않습니다.
    await requestLyingCheck(ctx, { incident: { ...incident, ...updated }, userId: second.userId, step: 2, now });
  } else if (second) {
    const [recipient] = await tx.select({ name: recipients.name }).from(recipients).where(eq(recipients.id, incident.recipientId)).limit(1);
    await requestIncidentNotification(ctx, {
      incidentId: incident.id,
      userId: second.userId,
      type: INCIDENT_NOTIFICATION_TYPES.STEP_SECOND,
      step: 2,
      target: "ASSIGNEE",
      ...renderIncidentNotification("STEP_SECOND", { recipientName: recipient?.name ?? "" }),
      traceId: incident.traceId,
    });
  } else {
    // 보낼 곳이 없어도 2차 확인 타이머는 등록해 체인이 재확인으로 이어지게 합니다.
    deps.logger.warn("2차 담당자가 없어 2차 알림을 만들지 않음", { traceId: incident.traceId, incidentId: incident.id });
  }
  await scheduleReadTimer(ctx, deps.alert, { incidentId: incident.id, traceId: incident.traceId, step: 2, enteredAt: now });
  deps.logger.info("2차로 넘김", { traceId: incident.traceId, incidentId: incident.id, reason });
  return {
    kind: "ADVANCED",
    change: { incidentId: incident.id, recipientId: incident.recipientId, status: "NOTIFYING_2ND", step: 2, updatedAt: now, traceId: incident.traceId },
  };
}

/**
 * 2단계의 확인·조치 타이머 만료(F-ESC-02 5번). 상태는 `NOTIFYING_2ND`로 두고 재확인을 시작합니다(#105 `beginRecheck`):
 * 새 요청 번호, 다음 동작 `RECHECK`, 마감 지금 + `alert.recheck_sec`, 재확인 타이머. 커밋한 뒤 감지 기기에 `RECHECK_REQUEST`를 보냅니다.
 */
async function startRecheckAfterSecond(
  ctx: OutboxContext,
  deps: StepTimeoutDeps,
  incident: IncidentRow,
  now: Date,
  reason: StepChangeReason,
): Promise<PhaseHandlerResult> {
  const fromPhase = incident.timerPhase;
  const started = await beginRecheck(ctx, deps, incident, now, {
    condition: and(
      eq(incidents.status, "NOTIFYING_2ND"),
      eq(incidents.currentStep, 2),
      inArray(incidents.timerPhase, ["READ", "ACTION"]),
      // 읽은 뒤 방식이 바뀌었으면(그 사이 손으로 낙상 체인으로 전환) 이 사건은 방식을 그대로 둡니다.
      eq(incidents.escalationMode, incident.escalationMode),
    ),
    isRetry: false,
    // 누움 확인 사건은 2차도 응답하지 않아 재확인을 시작할 때 낙상 체인(`CHAIN`)이 됩니다(F-INC-08, 부록 B 205번).
    switchToChain: incident.escalationMode === "CONFIRM_ONLY",
  });
  if (!started) {
    return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
  }
  const isLying = incident.escalationMode === "CONFIRM_ONLY";
  await recordIncidentEvent(ctx.tx, {
    incidentId: incident.id,
    kind: "STEP_CHANGED",
    detail: { reason, step: 2, fromPhase, toPhase: "RECHECK", ...(isLying ? { fromMode: "CONFIRM_ONLY", toMode: "CHAIN" } : {}) },
    occurredAt: now,
  });
  if (isLying) {
    await notifyGuardiansOfLyingChain(ctx, incident, now);
  }
  deps.logger.info("2차 무응답, 재확인을 시작함", { traceId: incident.traceId, incidentId: incident.id, reason });
  return {
    kind: "ADVANCED",
    change: { incidentId: incident.id, recipientId: incident.recipientId, status: "NOTIFYING_2ND", step: 2, updatedAt: now, traceId: incident.traceId },
    afterCommit: started.afterCommit,
  };
}
