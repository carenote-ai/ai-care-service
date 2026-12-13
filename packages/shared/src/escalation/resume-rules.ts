import type { EscalationPhase, Step } from "@ai-care/contracts";
import { and, count, desc, eq } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";
import { incidentEvents, incidents, notifications, recipientAssignments } from "../db/schema/index.js";
import { recordIncidentEvent } from "../incident/incident-events.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import type { OutboxContext } from "../queue/outbox.js";
import type { EscalationPhaseHandler, EscalationPhaseRegistry, IncidentRow, PhaseHandlerInput, PhaseHandlerResult } from "./phase-registry.js";
import { enqueueEscalationTimer, readTimerDueAt, STEP_STATUS } from "./timers.js";

// 늦어진 사건 이어 가기 (명세 03 F-ESC-08 2~4번, F-ESC-09 5번, 이슈 #107 할 일 7·8).
// 단계별 처리기 등록표를 감싸, 타이머 메시지·주기 점검·DLQ 처리기 어느 쪽에서 불러도 같은 규칙을 씁니다.
// 늦음은 사건의 마감 시각(`timer_due_at`, 타이머 메시지의 `dueAt`과 같은 값)에서 DB 시각까지로 잽니다. 사건 발생 시각은 쓰지 않습니다(F-ESC-08 2번).
//
// - `alert.stale_message_min` 안쪽으로 늦음: 처리기를 그대로 부릅니다(다음 단계로).
// - 그보다 늦음, 다음 동작이 확인·조치 대기(`READ`·`ACTION`): 멈춘 단계의 단계 알림을 그 단계 담당자에게 다시 보내고, 지금을 단계에 들어간 시각으로 다시 잡습니다.
//   다음 단계로 건너뛰지 않으므로 2단계가 30분 늦어도 재확인 없이 119로 가지 않습니다(F-ESC-08 3번).
// - 그보다 늦음, 다른 다음 동작(재확인·119 보류 등): 처리기를 그대로 부릅니다. 그 처리기들은 119 전에 항상 재확인을 거칩니다.
// - 늦게 이어 간 사건에는 사건 이력 `RESUMED`를 남깁니다(사건 상세의 `resumedAt`, 통계의 이어 간 사건 수).
// - 늦음이 `alert.stale_message_min`을 넘고 사건이 감지된 지 `alert.resume_limit_hour`(24)시간이 넘었으면 잇지 않습니다(F-ESC-08 4번):
//   다음 동작과 마감을 비워 점검이 다시 잡지 않게 하고, 1·2차 담당자에게 `INCIDENT_NOT_RESUMED`, 운영에 `INCIDENT_STALE_24H`를 한 번 보냅니다.
//   사건 상태는 바꾸지 않습니다(`EXPIRED`를 쓰지 않음, F-ESC-08 7번).
// - 접수만 다시 하는 `CALL_RETRY`는 늦어도 그대로 부릅니다. 119 접수 자체는 막지 않습니다(F-ESC-08 3번).
//
// "먼저 지금 상태를 봅니다"(F-ESC-08 1번: 회복이면 회복 확인 대기, 좌표가 없으면 상태를 볼 수 없음)는 그 단계를 만드는 #109·#129가 더합니다.

export interface ResumeRulesDeps {
  /** `resume_limit_hour`: 잇지 않는 사건의 나이(시간). 명세 F-ESC-08 4번 "24시간이 넘은 사건", 감지 앱이 이벤트를 보관하는 한도와 같습니다. */
  alert: Pick<DetectionConfig["alert"], "read_timeout_sec" | "stale_message_min" | "resume_limit_hour">;
  logger: Logger;
  /** 24시간이 넘은 사건을 운영에 알립니다(#80). 커밋한 뒤에 부릅니다. */
  sendOpsAlert: SendOpsAlert;
}

const STEP_WAIT_PHASES: readonly EscalationPhase[] = ["READ", "ACTION"];
const ALWAYS_RUN_PHASES: readonly EscalationPhase[] = ["CALL_RETRY"];

/** 마감 시각에서 지금(DB 시각)까지 늦은 밀리초. 마감이 없으면 0 */
export function lateMsOf(incident: Pick<IncidentRow, "timerDueAt">, now: Date): number {
  return incident.timerDueAt === null ? 0 : Math.max(0, now.getTime() - incident.timerDueAt.getTime());
}

/** 사건이 감지된 지 `alert.resume_limit_hour`시간을 넘었나(F-ESC-08 4번). DB 시각으로 잽니다. DLQ 처리기의 부록 B 312번 한계도 같은 판정을 씁니다(#579). */
export function isOverResumeLimit(incident: Pick<IncidentRow, "detectedAt">, now: Date, alert: Pick<DetectionConfig["alert"], "resume_limit_hour">): boolean {
  return now.getTime() - incident.detectedAt.getTime() > alert.resume_limit_hour * 60 * 60 * 1000;
}

/** 등록표의 모든 처리기에 늦어진 사건 규칙을 씌웁니다. */
export function withResumeRules(registry: EscalationPhaseRegistry, deps: ResumeRulesDeps): EscalationPhaseRegistry {
  const wrapped: Partial<Record<EscalationPhase, EscalationPhaseHandler>> = {};
  for (const [phase, handler] of Object.entries(registry) as [EscalationPhase, EscalationPhaseHandler | undefined][]) {
    if (handler) {
      wrapped[phase] = (input) => runWithResumeRules(phase, handler, input, deps);
    }
  }
  return Object.freeze(wrapped);
}

async function runWithResumeRules(phase: EscalationPhase, handler: EscalationPhaseHandler, input: PhaseHandlerInput, deps: ResumeRulesDeps): Promise<PhaseHandlerResult> {
  const { incident, now } = input;
  const lateMs = lateMsOf(incident, now);
  const isStale = lateMs > deps.alert.stale_message_min * 60 * 1000;
  if (!isStale || ALWAYS_RUN_PHASES.includes(phase)) {
    return handler(input);
  }
  if (isOverResumeLimit(incident, now, deps.alert)) {
    return stopTooOldIncident(input, phase, deps);
  }
  const lateBySec = Math.floor(lateMs / 1000);
  if (STEP_WAIT_PHASES.includes(phase)) {
    const step = incident.currentStep as Step | null;
    if (step !== null && incident.status === STEP_STATUS[step]) {
      return restartStep(input, phase, step, lateBySec, deps);
    }
    return handler(input);
  }
  const result = await handler(input);
  if (result.kind === "ADVANCED") {
    await recordIncidentEvent(input.ctx.tx, { incidentId: incident.id, kind: "RESUMED", detail: { reason: "STALE", fromPhase: phase }, occurredAt: now });
    deps.logger.info("늦어진 사건을 이어 감", { traceId: incident.traceId, incidentId: incident.id, phase, lateBySec });
  }
  return result;
}

/**
 * 이 사건의 상태·다음 동작이 그대로일 때만 바꾸는 조건. 부르는 쪽(`runEscalationPhase`)이 사건 행을 잠근 채 부르므로 마감 시각은 비교하지 않습니다
 * (DB는 마이크로초, JS 시각은 밀리초까지라 같은 마감도 다르게 보일 수 있음).
 */
const unchangedTimer = (incident: IncidentRow, phase: EscalationPhase) =>
  and(eq(incidents.id, incident.id), eq(incidents.status, incident.status), eq(incidents.timerPhase, phase));

/**
 * 멈춘 단계를 처음부터 다시 잽니다(F-ESC-08 2번). 그 단계 담당자에게 단계 알림을 다시 보내고(지난 알림과 같은 제목·본문),
 * 다음 동작 `READ`, 마감 지금 + `alert.read_timeout_sec`, 확인 타이머를 다시 등록합니다. 상태와 단계는 그대로입니다.
 * 다시 보내는 알림은 일반 단계 알림이라 발송 실패 규칙(F-ESC-04)을 그대로 따릅니다.
 */
async function restartStep(input: PhaseHandlerInput, phase: EscalationPhase, step: Step, lateBySec: number, deps: ResumeRulesDeps): Promise<PhaseHandlerResult> {
  const { ctx, incident, now } = input;
  const { tx } = ctx;
  const dueAt = readTimerDueAt(now, deps.alert);
  const changed = await tx
    .update(incidents)
    .set({ stepEnteredAt: now, timerPhase: "READ", timerDueAt: dueAt })
    .where(and(unchangedTimer(incident, phase), eq(incidents.currentStep, step)))
    .returning({ id: incidents.id });
  if (changed.length === 0) {
    return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
  }
  await recordIncidentEvent(tx, { incidentId: incident.id, kind: "RESUMED", detail: { reason: "STALE", step, fromPhase: phase, toPhase: "READ" }, occurredAt: now });
  const resent = await resendStepNotification(ctx, incident, step);
  // 같은 단계·`READ`를 다시 등록하므로 중복 방지 키가 처음 타이머와 겹치지 않게 다시 등록한 횟수를 붙입니다(#105의 `seq`).
  const [resumed] = await tx.select({ n: count() }).from(incidentEvents).where(and(eq(incidentEvents.incidentId, incident.id), eq(incidentEvents.kind, "RESUMED")));
  await enqueueEscalationTimer(ctx, {
    incidentId: incident.id,
    traceId: incident.traceId,
    step,
    phase: "READ",
    dueAt,
    delaySec: deps.alert.read_timeout_sec,
    seq: Number(resumed?.n ?? 1),
  });
  deps.logger.info("늦어진 사건의 멈춘 단계를 다시 시작함", { traceId: incident.traceId, incidentId: incident.id, step, phase, lateBySec, resent });
  return {
    kind: "ADVANCED",
    change: { incidentId: incident.id, recipientId: incident.recipientId, status: incident.status, step, updatedAt: now, traceId: incident.traceId },
  };
}

/** 그 단계 담당자에게 지난 단계 알림과 같은 제목·본문으로 다시 보냅니다. 보낸 수를 돌려줍니다. */
async function resendStepNotification(ctx: OutboxContext, incident: IncidentRow, step: Step): Promise<number> {
  const { tx } = ctx;
  const [last] = await tx
    .select({ title: notifications.title, body: notifications.body })
    .from(notifications)
    .where(and(eq(notifications.incidentId, incident.id), eq(notifications.type, "INCIDENT_STEP"), eq(notifications.step, step)))
    .orderBy(desc(notifications.createdAt))
    .limit(1);
  if (!last) {
    return 0;
  }
  const assignees = await tx
    .select({ userId: recipientAssignments.userId })
    .from(recipientAssignments)
    .where(and(eq(recipientAssignments.recipientId, incident.recipientId), eq(recipientAssignments.alertPriority, step)));
  for (const { userId } of assignees) {
    await requestIncidentNotification(ctx, {
      incidentId: incident.id,
      userId,
      type: "INCIDENT_STEP",
      step,
      target: "ASSIGNEE",
      title: last.title,
      body: last.body,
      traceId: incident.traceId,
    });
  }
  return assignees.length;
}

/**
 * 감지된 지 24시간이 넘은 사건은 잇지 않습니다(F-ESC-08 4번). 다음 동작과 마감을 비우고, 1·2차 담당자에게 `INCIDENT_NOT_RESUMED`,
 * 커밋한 뒤 운영에 `INCIDENT_STALE_24H`를 보냅니다. 조건부 업데이트에 성공한 곳만 알리므로 여러 곳이 동시에 점검해도 한 번입니다.
 */
async function stopTooOldIncident(input: PhaseHandlerInput, phase: EscalationPhase, deps: ResumeRulesDeps): Promise<PhaseHandlerResult> {
  const { ctx, incident, now } = input;
  const { tx } = ctx;
  const changed = await tx.update(incidents).set({ timerPhase: null, timerDueAt: null }).where(unchangedTimer(incident, phase)).returning({ id: incidents.id });
  if (changed.length === 0) {
    return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
  }
  await notifyIncidentNotResumed(ctx, incident);
  const step = (incident.currentStep as Step | null) ?? null;
  deps.logger.warn("24시간이 넘은 사건이라 잇지 않음", { traceId: incident.traceId, incidentId: incident.id, phase });
  return {
    kind: "ADVANCED",
    change: { incidentId: incident.id, recipientId: incident.recipientId, status: incident.status, step, updatedAt: now, traceId: incident.traceId },
    afterCommit: async () => {
      await deps.sendOpsAlert({
        kind: "INCIDENT_STALE_24H",
        subjectId: incident.id,
        messageType: null,
        stage: step,
        reason: `NOT_RESUMED_${phase}`,
        discriminator: phase,
        traceId: incident.traceId,
      });
    },
  };
}

/**
 * 잇지 않은 사건을 1·2차 담당자에게 알립니다(`INCIDENT_NOT_RESUMED`, F-ESC-08 4번). 같은 트랜잭션의 아웃박스로 보냅니다.
 * 24시간이 넘은 사건을 잇지 않을 때(`stopTooOldIncident`)와 DLQ 처리기의 부록 B 312번 한계(#579)가 같은 알림을 씁니다.
 */
export async function notifyIncidentNotResumed(ctx: OutboxContext, incident: Pick<IncidentRow, "id" | "recipientId" | "traceId">): Promise<void> {
  const assignees = await ctx.tx
    .select({ userId: recipientAssignments.userId, priority: recipientAssignments.alertPriority })
    .from(recipientAssignments)
    .where(eq(recipientAssignments.recipientId, incident.recipientId));
  for (const { userId } of assignees.filter((a) => a.priority === 1 || a.priority === 2)) {
    await requestGeneralNotification(ctx, { userId, type: "INCIDENT_NOT_RESUMED", reference: { kind: "incident", id: incident.id }, traceId: incident.traceId });
  }
}
