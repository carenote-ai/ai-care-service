import type { EscalationPhase, IncidentStatus, Step } from "@ai-care/contracts";
import { and, eq, isNull } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";
import { incidents, recipients } from "../db/schema/index.js";
import { recordIncidentEvent } from "../incident/incident-events.js";
import type { Logger } from "../logger.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import type { Outbox, OutboxContext, OutboxDatabase } from "../queue/outbox.js";
import type { NotifyIncidentUpdated } from "../realtime/incident-updated.js";
import type { RedisLike } from "../realtime/redis.js";
import { readIncidentJudgment } from "../realtime/skeleton-store.js";
import { findAlertAssignees, findLinkedGuardians } from "./first-step.js";
import type { EscalationPhaseHandler, EscalationPhaseRegistry, IncidentChange, IncidentRow, PhaseHandlerInput, PhaseHandlerResult } from "./phase-registry.js";
import { dbNow, secondsAfter } from "./timers.js";

// 회복 판정과 회복 확인 대기 (명세 03 F-ESC-05, 이슈 #109).
//
// 1. 회복 적용(`applyRecovery`): 사건 모드 동안 서버가 계속 보는 판정 자료("감지 후 회복 여부", #101 `readIncidentJudgment`)가 회복이면 부릅니다.
//    - 1·2단계(`NOTIFYING_1ST`·`NOTIFYING_2ND`): 조건부 업데이트로 `RECOVERY_PENDING`, 회복 시각(`recovered_at`·`chain_stopped_at`),
//      다음 동작 `RECOVERY_RENOTICE`(지금 + `alert.recovery_renotice_min`). 남은 단계 타이머는 꺼냈을 때 다음 동작이 달라 버려집니다.
//    - 119 뒤(`ESCALATED_119`): 상태는 그대로 두고 회복 시각만 남긴 뒤, 커밋하고 나서 모의 119에 "정상 회복"을 보냅니다(F-ESC-07 6번).
//    - 회복 통보 `INCIDENT_RECOVERED`(일반 채널)를 현재 단계 이하 담당자(1단계면 1차, 2단계·119면 1·2차)와 보호자(공유 알림을 켠 경우)에게 한 번 보냅니다.
// 2. 어디서 부르나:
//    - API가 감지 기기의 좌표를 받을 때마다(`createRecoveryApplier`). 앉음·섬이 `alert.recovery_hold_sec` 이어진 그 좌표에서 바로 적용합니다.
//    - 단계를 넘기기 전(`withRecoveryCheck`): 확인·조치 대기(`READ`·`ACTION`) 처리기를 부르기 전에 판정 자료를 다시 보고, 회복이면 다음 단계로 넘기지 않습니다(F-ESC-05 2번, F-ESC-08 1번).
//    - 재확인(#105)이 "회복"이면 재확인 처리기가 상태를 바꾸고 `requestRecoveryNotices`로 같은 통보를 보냅니다.
//    - "상태 확인됨"(#129, G-58)은 통보를 보내지 않습니다.
// 3. 재통보(`RECOVERY_RENOTICE` 처리기): 마감이 지나면 같은 사람에게 한 번 더, 같은 때 2차에게도 일반 알림을 보내고 다음 동작을 비웁니다. 119는 없습니다(F-ESC-05 5번).
// 4. 닫기: "확인하고 끝내기"는 조치 API(#108)가 받습니다. 본인 "괜찮아요"(#170)는 `closeRecoveryPending`을 부릅니다. 닫히면 상태가 바뀌어 재통보 처리기가 아무것도 하지 않습니다.
//
// 대상자 폰(본인)에게 보내는 회복 통보는 대상자 폰 등록(#169)이 없어 보내지 않습니다(PR 본문).

/** 회복을 적용할 수 있는 상태. 1·2단계와 119 뒤입니다. */
export const RECOVERABLE_STATUSES = ["NOTIFYING_1ST", "NOTIFYING_2ND", "ESCALATED_119"] as const satisfies readonly IncidentStatus[];
/** 단계를 넘기기 전에 회복을 다시 보는 다음 동작. 재확인·119 보류·미룸은 119 전에 재확인을 거치므로 재확인 판정이 회복을 봅니다. */
const CHECK_BEFORE_PHASES: readonly EscalationPhase[] = ["READ", "ACTION"];

export type RecoveryConfig = Pick<DetectionConfig["alert"], "recovery_renotice_min">;

export type RecoveryResult =
  | { kind: "RECOVERED"; change: IncidentChange; isAfter119: boolean; notified: number }
  | { kind: "NO_CHANGE"; reason: "NOT_FOUND" | "NOT_RECOVERABLE" | "ALREADY_RECOVERED" | "ALREADY_CHANGED" };

const changeOf = (incident: Pick<IncidentRow, "id" | "recipientId" | "traceId">, status: IncidentStatus, step: Step | null, now: Date): IncidentChange => ({
  incidentId: incident.id,
  recipientId: incident.recipientId,
  status,
  step,
  updatedAt: now,
  traceId: incident.traceId,
});

/** 회복 통보를 받는 사람: 현재 단계 이하 담당자와 (공유 알림을 켠 경우) 보호자. 같은 사람은 한 번입니다. */
async function recoveryAudience(ctx: OutboxContext, incident: Pick<IncidentRow, "recipientId" | "currentStep" | "status">, options: { includeSecond: boolean }): Promise<string[]> {
  const { tx } = ctx;
  const { first, second } = await findAlertAssignees(tx, incident.recipientId);
  const isUpToSecond = options.includeSecond || incident.currentStep === 2 || incident.status === "ESCALATED_119";
  const users = [first, ...(isUpToSecond ? [second] : [])];
  const [recipient] = await tx.select({ isGuardianAlertEnabled: recipients.isGuardianAlertEnabled }).from(recipients).where(eq(recipients.id, incident.recipientId));
  if (recipient?.isGuardianAlertEnabled) {
    users.push(...(await findLinkedGuardians(tx, incident.recipientId)));
  }
  return [...new Set(users.filter((id): id is string => id !== null))];
}

/**
 * 회복 통보(`INCIDENT_RECOVERED`, 일반 채널)를 같은 트랜잭션에서 요청합니다. 보낸 사람 수를 돌려줍니다.
 * `includeSecond`(재통보)면 지금 단계와 상관없이 2차에게도 보냅니다.
 */
export async function requestRecoveryNotices(
  ctx: OutboxContext,
  incident: Pick<IncidentRow, "id" | "recipientId" | "currentStep" | "status" | "traceId">,
  options: { includeSecond?: boolean } = {},
): Promise<number> {
  const audience = await recoveryAudience(ctx, incident, { includeSecond: options.includeSecond ?? false });
  for (const userId of audience) {
    await requestGeneralNotification(ctx, { userId, type: "INCIDENT_RECOVERED", reference: { kind: "incident", id: incident.id }, traceId: incident.traceId });
  }
  return audience.length;
}

/**
 * 잠근 사건 행에 회복을 적용합니다. 부르는 쪽이 사건 행을 `FOR UPDATE`로 잠근 트랜잭션에서 부릅니다.
 * 바뀐 행이 0이면 통보를 보내지 않습니다. 119 뒤 회복이면 커밋한 뒤 `notifyRecovered119`를 불러야 합니다(`isAfter119`).
 */
export async function applyRecovery(ctx: OutboxContext, incident: IncidentRow, now: Date, alert: RecoveryConfig): Promise<RecoveryResult> {
  const { tx } = ctx;
  const step = (incident.currentStep as Step | null) ?? null;
  if (incident.status === "NOTIFYING_1ST" || incident.status === "NOTIFYING_2ND") {
    const changed = await tx
      .update(incidents)
      .set({
        status: "RECOVERY_PENDING",
        recoveredAt: now,
        chainStoppedAt: now,
        timerPhase: "RECOVERY_RENOTICE",
        timerDueAt: secondsAfter(now, alert.recovery_renotice_min * 60),
      })
      .where(and(eq(incidents.id, incident.id), eq(incidents.status, incident.status)))
      .returning({ id: incidents.id });
    if (changed.length === 0) {
      return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
    }
    await recordIncidentEvent(tx, { incidentId: incident.id, kind: "RECOVERED", detail: { fromStatus: incident.status, step }, occurredAt: now });
    const notified = await requestRecoveryNotices(ctx, incident);
    return { kind: "RECOVERED", change: changeOf(incident, "RECOVERY_PENDING", step, now), isAfter119: false, notified };
  }
  if (incident.status === "ESCALATED_119") {
    if (incident.recoveredAt !== null) {
      return { kind: "NO_CHANGE", reason: "ALREADY_RECOVERED" };
    }
    // 상태는 `ESCALATED_119` 그대로입니다. 회복 시각은 한 번만 남겨 통보와 "정상 회복" 메시지가 한 번만 갑니다.
    const changed = await tx
      .update(incidents)
      .set({ recoveredAt: now })
      .where(and(eq(incidents.id, incident.id), eq(incidents.status, "ESCALATED_119"), isNull(incidents.recoveredAt)))
      .returning({ id: incidents.id });
    if (changed.length === 0) {
      return { kind: "NO_CHANGE", reason: "ALREADY_RECOVERED" };
    }
    await recordIncidentEvent(tx, { incidentId: incident.id, kind: "RECOVERED", detail: { fromStatus: "ESCALATED_119", step }, occurredAt: now });
    const notified = await requestRecoveryNotices(ctx, incident);
    return { kind: "RECOVERED", change: changeOf(incident, "ESCALATED_119", step, now), isAfter119: true, notified };
  }
  return { kind: "NO_CHANGE", reason: "NOT_RECOVERABLE" };
}

/** 사건 모드의 판정 자료로 회복을 봅니다. 판정 자료의 시각은 Redis 서버 시각입니다. */
export interface RecoveryWatch {
  isRecovered(incidentId: string): Promise<boolean>;
}

export function createRecoveryWatch(redis: RedisLike): RecoveryWatch {
  return {
    async isRecovered(incidentId) {
      const judgment = await readIncidentJudgment(redis, incidentId, await redis.time());
      return judgment.isRecovered;
    },
  };
}

/** 119 뒤 회복을 모의 119에 알리는 함수(#104 `EmergencyCall.notifyRecovered`). 던지지 않게 감싸서 부릅니다. */
export type NotifyRecovered119 = (incidentId: string) => Promise<unknown>;

export interface RecoveryCheckDeps {
  watch: RecoveryWatch;
  alert: RecoveryConfig;
  logger: Logger;
  notifyRecovered119?: NotifyRecovered119;
}

/** 커밋한 뒤 할 일: 119 뒤 회복이면 "정상 회복" 메시지. */
function afterRecovery(deps: Pick<RecoveryCheckDeps, "logger" | "notifyRecovered119">, incident: Pick<IncidentRow, "id" | "traceId">, result: RecoveryResult): (() => Promise<void>) | undefined {
  if (result.kind !== "RECOVERED" || !result.isAfter119) {
    return undefined;
  }
  return async () => {
    if (!deps.notifyRecovered119) {
      deps.logger.error("119 뒤 회복이지만 119 접수 함수가 켜져 있지 않아 정상 회복을 알리지 못함", { traceId: incident.traceId, incidentId: incident.id });
      return;
    }
    await deps.notifyRecovered119(incident.id);
  };
}

/**
 * 확인·조치 대기 처리기를 부르기 전에 회복을 다시 봅니다(F-ESC-05 2번). 회복이면 다음 단계로 넘기지 않고 회복 확인 대기로 둡니다.
 * 늦어진 사건 규칙(`withResumeRules`)보다 바깥에 씌워, 늦게 이어 갈 때도 먼저 지금 상태를 봅니다(F-ESC-08 1번).
 * 판정 자료를 읽지 못하면 회복이 아닌 것으로 보고 원래 처리기를 부릅니다(체인을 멈추지 않음).
 */
export function withRecoveryCheck(registry: EscalationPhaseRegistry, deps: RecoveryCheckDeps): EscalationPhaseRegistry {
  const wrapped: Partial<Record<EscalationPhase, EscalationPhaseHandler>> = { ...registry };
  for (const phase of CHECK_BEFORE_PHASES) {
    const handler = registry[phase];
    if (!handler) {
      continue;
    }
    wrapped[phase] = async (input: PhaseHandlerInput): Promise<PhaseHandlerResult> => {
      const { ctx, incident, now } = input;
      if (incident.status === "NOTIFYING_1ST" || incident.status === "NOTIFYING_2ND") {
        let isRecovered = false;
        try {
          isRecovered = await deps.watch.isRecovered(incident.id);
        } catch (error) {
          deps.logger.warn("단계를 넘기기 전 회복 확인 실패, 원래 처리를 이어 감", { traceId: incident.traceId, incidentId: incident.id, reason: error instanceof Error ? error.name : "UNKNOWN" });
        }
        if (isRecovered) {
          const result = await applyRecovery(ctx, incident, now, deps.alert);
          if (result.kind === "RECOVERED") {
            deps.logger.info("단계를 넘기기 전 회복을 확인해 회복 확인 대기로 둠", { traceId: incident.traceId, incidentId: incident.id, phase, notified: result.notified });
            return { kind: "ADVANCED", change: result.change };
          }
        }
      }
      return handler(input);
    };
  }
  return Object.freeze(wrapped);
}

export interface RecoveryApplierDeps {
  db: Pick<OutboxDatabase, "select">;
  outbox: Pick<Outbox, "transaction">;
  watch: RecoveryWatch;
  alert: RecoveryConfig;
  logger: Logger;
  notifyRecovered119?: NotifyRecovered119;
  notifyIncidentUpdated?: NotifyIncidentUpdated;
}

/**
 * 좌표를 받은 뒤 부르는 회복 적용(API). 사건이 회복할 수 있는 상태이고 판정 자료가 회복이면 사건 행을 잠그고 적용합니다.
 * 회복이 아니거나 이미 적용됐으면 아무것도 하지 않습니다. 던지지 않습니다(좌표 수신을 막지 않음).
 */
export function createRecoveryApplier(deps: RecoveryApplierDeps): (incident: Pick<IncidentRow, "id" | "status" | "recoveredAt" | "traceId">) => Promise<RecoveryResult | null> {
  const { logger } = deps;
  return async (incident) => {
    const isCandidate =
      incident.status === "NOTIFYING_1ST" || incident.status === "NOTIFYING_2ND" || (incident.status === "ESCALATED_119" && incident.recoveredAt === null);
    if (!isCandidate) {
      return null;
    }
    try {
      if (!(await deps.watch.isRecovered(incident.id))) {
        return null;
      }
      const result = await deps.outbox.transaction(async (ctx) => {
        const [locked] = await ctx.tx.select().from(incidents).where(eq(incidents.id, incident.id)).for("update");
        if (!locked) {
          return { kind: "NO_CHANGE", reason: "NOT_FOUND" } as const;
        }
        return applyRecovery(ctx, locked, await dbNow(ctx.tx), deps.alert);
      });
      if (result.kind === "RECOVERED") {
        logger.info("좌표로 회복을 확인함", { traceId: incident.traceId, incidentId: incident.id, isAfter119: result.isAfter119, notified: result.notified });
        await deps.notifyIncidentUpdated?.({ ...result.change, isNew: false });
        await afterRecovery(deps, incident, result)?.();
      }
      return result;
    } catch (error) {
      logger.error("좌표로 회복을 적용하지 못함, 다음 좌표·단계 확인에서 다시 봄", { traceId: incident.traceId, incidentId: incident.id, reason: error instanceof Error ? error.name : "UNKNOWN" });
      return null;
    }
  };
}

/**
 * `RECOVERY_RENOTICE` 처리기(F-ESC-05 5번). 회복 확인 대기 사건의 마감이 지나면 회복 통보를 한 번 더 보내고, 같은 때 2차에게도 일반 알림을 보냅니다.
 * 그 뒤에는 보내지 않도록 다음 동작을 비웁니다. 사건은 사람이 닫을 때까지 `RECOVERY_PENDING`으로 남습니다(앱 목록의 "확인 필요"). 119는 없습니다.
 * 닫혔거나(조치·"괜찮아요"·새 사건) 상태가 바뀐 사건은 아무것도 하지 않습니다.
 */
export function createRecoveryRenoticeHandlers(deps: { logger: Logger }): EscalationPhaseRegistry {
  return {
    RECOVERY_RENOTICE: async ({ ctx, incident, now }: PhaseHandlerInput): Promise<PhaseHandlerResult> => {
      if (incident.status !== "RECOVERY_PENDING") {
        return { kind: "NO_CHANGE", reason: "NOT_RECOVERY_PENDING" };
      }
      const changed = await ctx.tx
        .update(incidents)
        .set({ timerPhase: null, timerDueAt: null })
        .where(and(eq(incidents.id, incident.id), eq(incidents.status, "RECOVERY_PENDING"), eq(incidents.timerPhase, "RECOVERY_RENOTICE")))
        .returning({ id: incidents.id });
      if (changed.length === 0) {
        return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
      }
      const notified = await requestRecoveryNotices(ctx, incident, { includeSecond: true });
      await recordIncidentEvent(ctx.tx, { incidentId: incident.id, kind: "RECOVERED", detail: { renotice: true }, occurredAt: now });
      deps.logger.info("회복 확인 대기 재통보", { traceId: incident.traceId, incidentId: incident.id, notified });
      return { kind: "ADVANCED", change: changeOf(incident, "RECOVERY_PENDING", (incident.currentStep as Step | null) ?? null, now) };
    },
  };
}

export type CloseRecoveryResult = { kind: "CLOSED"; change: IncidentChange } | { kind: "NO_CHANGE"; reason: "NOT_FOUND" | "NOT_RECOVERY_PENDING" };

/**
 * 회복 확인 대기 사건을 닫습니다. 본인 "괜찮아요"(#170, 종료 수단 `SELF_CONFIRM`)가 부릅니다.
 * 사건 행을 잠근 뒤 `RECOVERY_PENDING`일 때만 `RESOLVED`로 바꾸고 다음 동작을 비웁니다(남은 재통보는 가지 않음).
 * 시스템 판정·담당자 조치와 먼저 온 쪽이 적용됩니다(F-ESC-05 6번).
 */
export async function closeRecoveryPending(ctx: OutboxContext, input: { incidentId: string; closeMethod: "SELF_CONFIRM" }): Promise<CloseRecoveryResult> {
  const { tx } = ctx;
  const [incident] = await tx.select().from(incidents).where(eq(incidents.id, input.incidentId)).for("update");
  if (!incident) {
    return { kind: "NO_CHANGE", reason: "NOT_FOUND" };
  }
  if (incident.status !== "RECOVERY_PENDING") {
    return { kind: "NO_CHANGE", reason: "NOT_RECOVERY_PENDING" };
  }
  const now = await dbNow(tx);
  const changed = await tx
    .update(incidents)
    .set({ status: "RESOLVED", closeMethod: input.closeMethod, closedAt: now, closedBy: null, timerPhase: null, timerDueAt: null })
    .where(and(eq(incidents.id, incident.id), eq(incidents.status, "RECOVERY_PENDING")))
    .returning({ id: incidents.id });
  if (changed.length === 0) {
    return { kind: "NO_CHANGE", reason: "NOT_RECOVERY_PENDING" };
  }
  return { kind: "CLOSED", change: changeOf(incident, "RESOLVED", (incident.currentStep as Step | null) ?? null, now) };
}

