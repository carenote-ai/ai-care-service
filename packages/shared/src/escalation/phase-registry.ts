import type { EscalationPhase, IncidentStatus, Step } from "@ai-care/contracts";
import { eq } from "drizzle-orm";
import { incidents } from "../db/schema/index.js";
import type { OutboxContext } from "../queue/outbox.js";
import type { OpsAlertResult, SendOpsAlert } from "../ops-alert/send.js";
import { dbNow } from "./timers.js";

// 단계별 처리기 등록표 (이슈 #103 할 일 7). 사건의 다음 동작(`timer_phase`, `EscalationPhase`)마다 처리기를 하나 둡니다.
// 타이머 메시지(긴급 워커), 주기 점검(#107), DLQ 처리기가 같은 표와 같은 함수(`runEscalationPhase`)로 처리기를 부릅니다.
// 이 이슈는 표와 `READ`·`ACTION` 처리기를 만들고, 다른 단계는 그 단계를 만드는 이슈가 등록합니다:
//   `RECHECK`·`CALL_HOLD`·`CAP_DEFERRED`(#105), `CALL_RETRY`(#107), `UNOBSERVED`(#129. 관리자 모의 낙상 사건은 `mock-fall.ts`의 `isUnobservedCandidate`로 뺌), `RECOVERY_RENOTICE`(#109),
//   `DISPATCH_CHECK`·`CLOSE_CHECK`(#135), `HELP_GRACE`(#170), 누움 확인 방식 분기(#176).
// 처리기가 없는 단계가 오면 사건을 바꾸지 않고 운영 알림(`UNKNOWN_NEXT_ACTION`)을 한 번 보냅니다(`alertUnhandledPhase`).
// 누움 확인의 `CONFIRM_ONLY`는 사건의 알림 방식 값이라 이 표의 단계가 아닙니다.

export type IncidentRow = typeof incidents.$inferSelect;

/** 커밋된 뒤 실시간으로 알릴 사건 변경(`INCIDENT_UPDATED`, #101). */
export interface IncidentChange {
  incidentId: string;
  recipientId: string;
  status: IncidentStatus;
  step: Step | null;
  updatedAt: Date;
  traceId: string;
}

export interface PhaseHandlerInput {
  /** 부르는 쪽의 트랜잭션. 상태 변경, 다음 메시지(아웃박스), 사건 이력을 모두 여기에 넣습니다. */
  ctx: OutboxContext;
  /** `FOR UPDATE`로 잠근 사건 행 */
  incident: IncidentRow;
  /** DB 시각 */
  now: Date;
}

export type PhaseHandlerResult =
  /**
   * 사건을 바꿨습니다. `afterCommit`은 커밋한 뒤에만 부르는 일입니다(감지 기기에 재확인 요청, 119 접수 공통 함수 호출 등, #105).
   * DB 잠금을 쥔 채 외부 호출을 하지 않으려고 나눕니다. 부르는 쪽(타이머 처리기, 주기 점검 #107)이 커밋 뒤에 부르고, 던지지 않게 감쌉니다.
   */
  | { kind: "ADVANCED"; change: IncidentChange; afterCommit?: () => Promise<void> }
  /** 이미 다른 처리가 끝냈거나 조건이 맞지 않아 아무것도 하지 않았습니다(조건부 업데이트의 바뀐 행 0 포함). */
  | { kind: "NO_CHANGE"; reason: string };

/** 처리기. 조건부 업데이트로만 상태를 바꾸고, 바뀐 행이 0이면 다음 동작(알림, 119)을 넣지 않습니다. */
export type EscalationPhaseHandler = (input: PhaseHandlerInput) => Promise<PhaseHandlerResult>;

export type EscalationPhaseRegistry = Readonly<Partial<Record<EscalationPhase, EscalationPhaseHandler>>>;

/** 여러 이슈가 만든 처리기 묶음을 한 표로 합칩니다. 같은 단계를 두 곳이 등록하면 던집니다(기동할 때 드러나게). */
export function createEscalationPhaseRegistry(...parts: EscalationPhaseRegistry[]): EscalationPhaseRegistry {
  const merged: Partial<Record<EscalationPhase, EscalationPhaseHandler>> = {};
  for (const part of parts) {
    for (const [phase, handler] of Object.entries(part) as [EscalationPhase, EscalationPhaseHandler | undefined][]) {
      if (!handler) {
        continue;
      }
      if (merged[phase]) {
        throw new Error(`단계별 처리기가 두 번 등록됨: ${phase}`);
      }
      merged[phase] = handler;
    }
  }
  return Object.freeze(merged);
}

/** 타이머 메시지가 가리키는 단계. 주기 점검처럼 메시지 없이 부르면 생략합니다. */
export interface TimerRef {
  step: Step;
  phase: EscalationPhase;
  dueAt: Date;
}

/** 마감 시각을 같은 값으로 보는 범위(ms). 같은 타이머는 같은 값을 쓰고, 다시 등록한 타이머는 몇 초 이상 차이 납니다. */
const DUE_MATCH_MS = 1000;

/**
 * 타이머 메시지가 지금 사건의 타이머인지. 사건의 다음 동작·단계·마감 시각이 메시지와 같아야 합니다.
 * 다르면 그 사이 조치 타이머가 등록됐거나(확인 → 조치) 다음 단계로 넘어간 것이라 지난 타이머입니다.
 * 단계 없이 다음 동작만 있는 사건(늦게 도착한 기록의 `RECHECK` 등)은 단계를 비교하지 않습니다.
 */
export function isTimerCurrent(incident: Pick<IncidentRow, "timerPhase" | "currentStep" | "timerDueAt">, timer: TimerRef): boolean {
  return (
    incident.timerPhase === timer.phase &&
    (incident.currentStep === null || incident.currentStep === timer.step) &&
    incident.timerDueAt !== null &&
    Math.abs(incident.timerDueAt.getTime() - timer.dueAt.getTime()) < DUE_MATCH_MS
  );
}

export type EscalationRunResult =
  | (PhaseHandlerResult & { phase: EscalationPhase })
  /** 처리기를 부르지 않고 버림: 사건 없음, 다음 동작 없음, 지난 타이머, 아직 마감 전(주기 점검) */
  | { kind: "DISCARDED"; reason: "NOT_FOUND" | "NO_PHASE" | "STALE" | "NOT_DUE" }
  /** 처리기가 없는 단계. 사건은 바꾸지 않았습니다. 부르는 쪽이 `alertUnhandledPhase`로 운영에 알립니다. */
  | { kind: "UNHANDLED"; phase: EscalationPhase; step: Step | null; traceId: string };

/**
 * 사건 하나의 다음 동작을 실행합니다(F-NTF-01 10번). 타이머 메시지, 주기 점검(#107), DLQ 처리기가 같은 함수를 부릅니다.
 * 사건 행을 잠그고(`FOR UPDATE`) 지금 다음 동작(`timer_phase`)에 맞는 처리기를 부릅니다. 조치와 동시에 와도 잠금 뒤의 상태로 판단합니다.
 * - `timer`가 있으면(타이머 메시지) 그 타이머가 지금 사건의 타이머일 때만 처리합니다.
 * - `timer`가 없으면(주기 점검) 마감 시각이 DB 시각으로 지났을 때만 처리합니다.
 */
export async function runEscalationPhase(
  ctx: OutboxContext,
  registry: EscalationPhaseRegistry,
  request: { incidentId: string; timer?: TimerRef },
): Promise<EscalationRunResult> {
  const { tx } = ctx;
  const [incident] = await tx.select().from(incidents).where(eq(incidents.id, request.incidentId)).for("update");
  if (!incident) {
    return { kind: "DISCARDED", reason: "NOT_FOUND" };
  }
  const phase = incident.timerPhase;
  if (phase === null) {
    return { kind: "DISCARDED", reason: "NO_PHASE" };
  }
  const now = await dbNow(tx);
  if (request.timer) {
    if (!isTimerCurrent(incident, request.timer)) {
      return { kind: "DISCARDED", reason: "STALE" };
    }
  } else if (incident.timerDueAt === null || incident.timerDueAt.getTime() > now.getTime()) {
    return { kind: "DISCARDED", reason: "NOT_DUE" };
  }
  const handler = registry[phase];
  if (!handler) {
    return { kind: "UNHANDLED", phase, step: (incident.currentStep as Step | null) ?? null, traceId: incident.traceId };
  }
  return { ...(await handler({ ctx, incident, now })), phase };
}

/**
 * 처리기가 없는 단계를 운영에 알립니다(할 일 7). 같은 사건·단계는 한 번만 갑니다(운영 알림의 중복 방지 키: 사건 ID·단계·다음 동작).
 * 메시지에서 왔든 주기 점검에서 왔든 같은 알림 한 건이 되도록 메시지 종류는 싣지 않습니다. 개인정보 없이 ID와 코드만 싣습니다.
 */
export function alertUnhandledPhase(
  sendOpsAlert: SendOpsAlert,
  input: { incidentId: string; phase: EscalationPhase; step: Step | null; traceId: string },
): Promise<OpsAlertResult> {
  return sendOpsAlert({
    kind: "UNKNOWN_NEXT_ACTION",
    subjectId: input.incidentId,
    messageType: null,
    stage: input.step,
    // 알림에 어느 단계인지 보이도록 사유 코드에 단계 값을 붙입니다(값은 enum이라 개인정보가 아님).
    reason: `NO_HANDLER_${input.phase}`,
    discriminator: input.phase,
    traceId: input.traceId,
  });
}
