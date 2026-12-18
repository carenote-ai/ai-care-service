import { idempotencyKey, type EscalationPhase, type IncidentStatus, type Step } from "@ai-care/contracts";
import { and, eq, sql } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";
import { CHAIN_ACTIVE_STATUSES, incidents, notifications, recipientAssignments } from "../db/schema/index.js";
import { createEnvelope } from "../queue/envelope.js";
import type { DbExecutor, OutboxContext } from "../queue/outbox.js";

// 확인·조치 타이머 등록 (명세 03 F-ESC-02, 이슈 #103 할 일 1~3).
// 타이머는 SQS 지연 메시지(`ESCALATION_TIMER`)로 미리 등록하고, 마감 시각은 사건에도 저장합니다(`timer_phase`·`timer_due_at`).
// 사건 상태·마감 시각 변경과 타이머 메시지(아웃박스)는 부르는 쪽의 트랜잭션 하나에 들어갑니다. 중복 방지 키는 `ESCALATION_TIMER:{incidentId}:{step}:{phase}`.

export type AlertTimerConfig = Pick<DetectionConfig["alert"], "read_timeout_sec" | "action_timeout_sec">;

/** 단계(1·2)에 맞는 체인 상태. */
export const STEP_STATUS = { 1: "NOTIFYING_1ST", 2: "NOTIFYING_2ND" } as const satisfies Record<Step, IncidentStatus>;

export const secondsAfter = (at: Date, sec: number): Date => new Date(at.getTime() + sec * 1000);

/** 확인 타이머의 마감: 단계에 들어간 시각 + `alert.read_timeout_sec`. 발송 성공 시각과 관계없습니다(F-ESC-02, 부록 B 156번). */
export function readTimerDueAt(enteredAt: Date, alert: Pick<AlertTimerConfig, "read_timeout_sec">): Date {
  return secondsAfter(enteredAt, alert.read_timeout_sec);
}

/** DB 시각(트랜잭션 시작 시각). 마감은 이 값으로 잽니다(기기·프로그램 시각을 믿지 않음). */
export async function dbNow(tx: Pick<DbExecutor, "execute">): Promise<Date> {
  const result = await tx.execute<{ now: Date | string }>(sql`SELECT now() AS now`);
  return new Date(result.rows[0]!.now);
}

export interface EscalationTimerInput {
  incidentId: string;
  /** 사건의 추적 ID를 그대로 잇습니다. */
  traceId: string;
  step: Step;
  phase: EscalationPhase;
  /** 사건의 `timer_due_at`과 같은 값. 워커는 이 값으로 지난 타이머를 가려냅니다. */
  dueAt: Date;
  /** SQS 지연(초). 15분(`SQS_MAX_DELAY_SEC`)을 넘으면 아웃박스가 막습니다. 그보다 긴 대기는 마감 시각과 주기 점검(#107)으로만 다룹니다. */
  delaySec: number;
  /**
   * 같은 단계·종류를 다시 등록한 횟수. 처음 등록은 0입니다. 확인·조치 타이머는 0만 씁니다.
   * 재확인(`RECHECK`)은 한 사건에서 여러 번 등록됩니다(판정 불가 뒤, 119 보류 뒤, 전체 상한으로 미룬 뒤, #105). 1부터는 중복 방지 키에 붙습니다(`escalationTimerKey`).
   * 지난 타이머는 `seq`가 아니라 `dueAt`으로 가려냅니다.
   */
  seq?: number;
}

/**
 * 타이머 메시지의 중복 방지 키. 처음 등록(`seq` 0)은 contracts의 `ESCALATION_TIMER:{incidentId}:{step}:{phase}` 그대로이고,
 * 같은 단계·종류를 다시 등록하면 `:{seq}`를 붙입니다. 붙이지 않으면 처리된 첫 메시지의 키에 막혀 두 번째 재확인 타이머가 버려집니다(#105 PR 본문).
 */
export function escalationTimerKey(incidentId: string, step: Step, phase: EscalationPhase, seq = 0): string {
  const base = idempotencyKey.escalationTimer(incidentId, step, phase);
  return seq === 0 ? base : `${base}:${seq}`;
}

/** 타이머 메시지를 부르는 쪽 트랜잭션의 아웃박스에 넣습니다. 사건의 `timer_phase`·`timer_due_at`은 부르는 쪽이 같은 트랜잭션에서 바꿉니다. */
export async function enqueueEscalationTimer(ctx: OutboxContext, input: EscalationTimerInput): Promise<{ id: string }> {
  return ctx.enqueue({
    queue: "EMERGENCY",
    delaySec: input.delaySec,
    message: createEnvelope({
      type: "ESCALATION_TIMER",
      idempotencyKey: escalationTimerKey(input.incidentId, input.step, input.phase, input.seq ?? 0),
      traceId: input.traceId,
      incidentId: input.incidentId,
      payload: { step: input.step, phase: input.phase, seq: input.seq ?? 0, dueAt: input.dueAt.toISOString() },
    }),
  });
}

/**
 * 확인 타이머(`READ`)를 등록합니다(할 일 1). 단계에 들어가는 트랜잭션에서 부릅니다: 1단계는 사건 생성(#100), 2단계는 2차 전이.
 * 사건의 `timer_phase`=`READ`, `timer_due_at`=`readTimerDueAt(enteredAt)`은 부르는 쪽이 같은 트랜잭션에서 저장합니다.
 */
export async function scheduleReadTimer(
  ctx: OutboxContext,
  alert: Pick<AlertTimerConfig, "read_timeout_sec">,
  input: { incidentId: string; traceId: string; step: Step; enteredAt: Date },
): Promise<{ dueAt: Date }> {
  const dueAt = readTimerDueAt(input.enteredAt, alert);
  await enqueueEscalationTimer(ctx, { incidentId: input.incidentId, traceId: input.traceId, step: input.step, phase: "READ", dueAt, delaySec: alert.read_timeout_sec });
  return { dueAt };
}

export type ActionTimerResult =
  | { kind: "REGISTERED"; incidentId: string; step: Step; dueAt: Date }
  /** 타이머에 영향을 주지 않는 열람. 열람 기록은 부르는 쪽이 그대로 남깁니다. */
  | { kind: "IGNORED"; reason: "NOT_STEP_NOTIFICATION" | "NOT_CURRENT_STEP" | "NOT_CURRENT_ASSIGNEE" | "ALREADY_REGISTERED" };

/**
 * 조치 타이머(`ACTION`)를 등록합니다(할 일 2, F-ESC-02, F-NTF-01 3번). 그 단계 담당자의 **첫 열람**부터 `alert.action_timeout_sec`입니다.
 * #126의 열람 API가 알림을 `READ`로 기록한 트랜잭션에서 부릅니다. 열람만 기록되고 타이머가 빠지면 체인이 멈추므로 같은 트랜잭션이어야 합니다.
 *
 * 타이머에 영향을 주는 열람: 지금 단계(`current_step`)의 단계 알림(`INCIDENT_STEP`, 누움 확인 방식 사건은 `LYING_CHECK`, 같은 `step`)이고, 읽은 사람이 지금 그 단계에 배정된 담당자이며,
 * 사건이 아직 확인 대기(`timer_phase`=`READ`)일 때. 다른 사람의 열람, 이미 다음 단계로 넘어간 뒤의 열람, 두 번째 열람은 아무것도 바꾸지 않습니다.
 * 열람(확인)만으로 체인을 멈추지 않습니다. 사건 상태는 그대로 두고 마감 시각만 "열람 + 60초"로 바꿉니다.
 * 잠금 순서는 사건 → 알림입니다(#304): 부르는 쪽이 알림 행을 잠갔다면 그보다 먼저 이 사건 행을 잠가 둬야 조치 저장과 교착하지 않습니다.
 */
export async function registerActionTimer(
  ctx: OutboxContext,
  alert: Pick<AlertTimerConfig, "action_timeout_sec">,
  input: { notificationId: string },
): Promise<ActionTimerResult> {
  const { tx } = ctx;
  const [note] = await tx
    .select({ userId: notifications.userId, incidentId: notifications.incidentId, step: notifications.step, type: notifications.type })
    .from(notifications)
    .where(eq(notifications.id, input.notificationId))
    .limit(1);
  if (!note || (note.type !== "INCIDENT_STEP" && note.type !== "LYING_CHECK") || note.incidentId === null || note.userId === null || (note.step !== 1 && note.step !== 2)) {
    return { kind: "IGNORED", reason: "NOT_STEP_NOTIFICATION" };
  }
  const step = note.step as Step;
  // 2차 전이·조치와 겹치지 않게 사건 행을 잠그고 읽습니다.
  const [incident] = await tx.select().from(incidents).where(eq(incidents.id, note.incidentId)).for("update");
  if (!incident || incident.currentStep !== step || incident.status !== STEP_STATUS[step]) {
    return { kind: "IGNORED", reason: "NOT_CURRENT_STEP" };
  }
  if (incident.timerPhase !== "READ") {
    return { kind: "IGNORED", reason: "ALREADY_REGISTERED" };
  }
  const [assigned] = await tx
    .select({ id: recipientAssignments.id })
    .from(recipientAssignments)
    .where(and(eq(recipientAssignments.recipientId, incident.recipientId), eq(recipientAssignments.userId, note.userId), eq(recipientAssignments.alertPriority, step)))
    .limit(1);
  if (!assigned) {
    return { kind: "IGNORED", reason: "NOT_CURRENT_ASSIGNEE" };
  }

  const now = await dbNow(tx);
  const dueAt = secondsAfter(now, alert.action_timeout_sec);
  const updated = await tx
    .update(incidents)
    .set({ timerPhase: "ACTION", timerDueAt: dueAt })
    .where(and(eq(incidents.id, incident.id), eq(incidents.status, STEP_STATUS[step]), eq(incidents.currentStep, step), eq(incidents.timerPhase, "READ")))
    .returning({ id: incidents.id });
  if (updated.length === 0) {
    return { kind: "IGNORED", reason: "ALREADY_REGISTERED" };
  }
  await enqueueEscalationTimer(ctx, { incidentId: incident.id, traceId: incident.traceId, step, phase: "ACTION", dueAt, delaySec: alert.action_timeout_sec });
  return { kind: "REGISTERED", incidentId: incident.id, step, dueAt };
}

/** 체인이 진행 중인 상태인지. */
export function isChainActive(status: IncidentStatus): boolean {
  return (CHAIN_ACTIVE_STATUSES as readonly IncidentStatus[]).includes(status);
}
