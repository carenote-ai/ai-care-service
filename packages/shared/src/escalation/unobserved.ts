import type { EscalationPhase, Step } from "@ai-care/contracts";
import { and, asc, count, eq, inArray, isNull } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";
import { CHAIN_ACTIVE_STATUSES, incidentEvents, incidents, recipientAssignments, recipients } from "../db/schema/index.js";
import { recordIncidentEvent } from "../incident/incident-events.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { INCIDENT_NOTIFICATION_TYPES, renderIncidentNotification } from "../incident/notification-templates.js";
import type { Logger } from "../logger.js";
import type { Outbox, OutboxContext, OutboxDatabase } from "../queue/outbox.js";
import type { NotifyIncidentUpdated } from "../realtime/incident-updated.js";
import type { RedisLike } from "../realtime/redis.js";
import { readCameraPresence, readPostureSummaries, type CameraPresence, type PostureSummaryRecord } from "../realtime/skeleton-store.js";
import { isUnobservedCandidate } from "./mock-fall.js";
import type { EscalationPhaseRegistry, IncidentChange, IncidentRow, PhaseHandlerInput, PhaseHandlerResult } from "./phase-registry.js";
import { dbNow, enqueueEscalationTimer, secondsAfter } from "./timers.js";

// "상태를 볼 수 없음" (명세 03 F-ESC-10, F-ESC-08 1번, 이슈 #129).
// 낙상 사건이 체인 진행 중인데 대상자의 카메라 전체에서 좌표가 `alert.unobserved_confirm_sec` 동안 들어오지 않으면 원인을 따지지 않고 이상으로 봅니다.
//
// 1. 들어감(`runUnobservedCheck`, 긴급 워커가 몇 초마다): 1·2차 담당자에게 동시에 `INCIDENT_UNOBSERVED`, 상태 `NOTIFYING_2ND`,
//    다음 동작 `UNOBSERVED`, 마감 지금 + `alert.unobserved_action_sec`, 사건 이력 `UNOBSERVED`. 서버가 켜진 뒤 `device.offline_threshold_sec` 동안은 들어가지 않습니다.
// 2. 마감(`UNOBSERVED` 처리기): 조치가 없으면 재확인 없이 119 접수 공통 함수(사유 `UNOBSERVED`). 하루·시스템 상한은 접수 함수의 게이트가 똑같이 셉니다.
// 3. 풀림:
//    - 카메라 한 대라도 좌표가 `alert.unobserved_release_sec` 이상 이어서 들어옴(`runUnobservedCheck`): 상태 `NOTIFYING_2ND` 그대로, 다음 동작 `ACTION`,
//      마감 지금 + `alert.action_timeout_sec`(2차 조치 제한시간을 새로 잼).
//    - "상태 확인됨"(`confirmIncidentState`, `POST /incidents/{incidentId}/state-confirmations`): `RECOVERY_PENDING`, `chain_stopped_at`,
//      다음 동작 `RECOVERY_RENOTICE`(지금 + `alert.recovery_renotice_min`). 회복 통보는 보내지 않습니다(G-58).
//    - 담당자의 조치: 조치 API가 사건을 끝내므로 따로 할 일이 없습니다.
// 실시간 좌표만 끊기고 감지 폰의 자세 요약이 오면 들어가지 않습니다(`hasFreshVisibleSummary`, F-ESC-10 끝의 안내, #177).
// 관리자 모의 낙상 사건(`isUnobservedCandidate`)은 좌표를 보내는 폰이 없어 뺍니다.

/** "상태를 볼 수 없음"으로 들어갈 수 있는 다음 동작. 확인·조치 대기와 재확인 중. 119 보류·미룸·접수 재시도·회복 확인 대기는 뺍니다. */
export const UNOBSERVED_FROM_PHASES = ["READ", "ACTION", "RECHECK"] as const satisfies readonly EscalationPhase[];

export type UnobservedConfig = Pick<
  DetectionConfig["alert"],
  "unobserved_confirm_sec" | "unobserved_action_sec" | "unobserved_release_sec" | "unobserved_frame_gap_sec" | "action_timeout_sec" | "recovery_renotice_min" | "recheck_summary_stale_sec"
>;

/** 좌표가 마지막으로 들어온 뒤(없으면 `sinceMs`부터) `confirmSec` 이상 지났는가. 카메라 한 대라도 최근에 들어왔으면 아닙니다. */
export function isUnobserved(cameras: readonly CameraPresence[], sinceMs: number, nowMs: number, confirmSec: number): boolean {
  const lastMs = Math.max(sinceMs, ...cameras.map((c) => c.lastFrameAtMs));
  return nowMs - lastMs >= confirmSec * 1000;
}

/**
 * 실시간 좌표는 없어도 감지 폰의 자세 요약이 `summaryStaleSec` 안에 왔고 사람이 보이면(`NOT_VISIBLE`이 아님) "상태를 볼 수 없음"이 아닙니다.
 * 요약으로 판정합니다(F-ESC-10 끝의 안내, F-ESC-11, #177). 요약이 사람 안 보임뿐이면 둘 다 없는 것으로 봅니다.
 */
export function hasFreshVisibleSummary(summaries: readonly PostureSummaryRecord[], nowMs: number, summaryStaleSec: number): boolean {
  return summaries.some((s) => s.posture !== "NOT_VISIBLE" && nowMs - s.receivedAtMs <= summaryStaleSec * 1000);
}

/** 카메라 한 대라도 좌표가 지금까지 끊기지 않고 `releaseSec` 이상 이어서 들어왔는가. `gapMs`보다 오래 끊겼으면 지금 들어오는 중이 아닙니다. */
export function isObservedAgain(cameras: readonly CameraPresence[], nowMs: number, releaseSec: number, gapMs: number): boolean {
  return cameras.some((c) => nowMs - c.lastFrameAtMs <= gapMs && c.lastFrameAtMs - c.streakSinceMs >= releaseSec * 1000);
}

const changeOf = (incident: Pick<IncidentRow, "id" | "recipientId" | "traceId">, status: IncidentChange["status"], step: Step | null, now: Date): IncidentChange => ({
  incidentId: incident.id,
  recipientId: incident.recipientId,
  status,
  step,
  updatedAt: now,
  traceId: incident.traceId,
});

/** 이 사건에서 "상태를 볼 수 없음"에 들어간 횟수. 다시 들어갈 때 타이머 중복 방지 키가 겹치지 않게 `seq`로 씁니다. */
async function unobservedCount(ctx: OutboxContext, incidentId: string): Promise<number> {
  const [row] = await ctx.tx
    .select({ n: count() })
    .from(incidentEvents)
    .where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, "UNOBSERVED")));
  return Number(row?.n ?? 0);
}

export type UnobservedTransition = { kind: "CHANGED"; change: IncidentChange } | { kind: "NO_CHANGE"; reason: string };

/**
 * "상태를 볼 수 없음"으로 들어갑니다(F-ESC-10 1·2번). 사건 행을 잠그고 다시 확인한 뒤 조건부 업데이트로 바꿉니다. 여러 워커가 동시에 불러도 한 번입니다.
 * 1·2차 담당자에게 각자의 순서(`step`)로 `INCIDENT_UNOBSERVED`를 보냅니다(받는 사람이 그 순서의 담당자라 체인 단계 확인에 막히지 않음).
 */
export async function enterUnobserved(ctx: OutboxContext, deps: { alert: UnobservedConfig; logger: Logger }, incidentId: string): Promise<UnobservedTransition> {
  const { tx } = ctx;
  const [incident] = await tx.select().from(incidents).where(eq(incidents.id, incidentId)).for("update");
  if (!incident || !isEnterable(incident)) {
    return { kind: "NO_CHANGE", reason: "NOT_CANDIDATE" };
  }
  const now = await dbNow(tx);
  const dueAt = secondsAfter(now, deps.alert.unobserved_action_sec);
  const changed = await tx
    .update(incidents)
    .set({
      status: "NOTIFYING_2ND",
      currentStep: 2,
      ...(incident.currentStep === 2 ? {} : { stepEnteredAt: now }),
      timerPhase: "UNOBSERVED",
      timerDueAt: dueAt,
      // 진행 중인 재확인은 "판정 불가"로 끝냅니다. 열어 두면 API가 좌표를 재확인 검사로만 받아(요청 번호 없는 좌표는 버림) 좌표로 풀리지 않을 수 있습니다.
      ...(incident.recheckRequestId !== null && incident.recheckResult === null ? { recheckResult: "UNKNOWN" as const } : {}),
    })
    .where(and(eq(incidents.id, incident.id), eq(incidents.status, incident.status), eq(incidents.timerPhase, incident.timerPhase!)))
    .returning({ id: incidents.id });
  if (changed.length === 0) {
    return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
  }
  await recordIncidentEvent(tx, {
    incidentId: incident.id,
    kind: "UNOBSERVED",
    detail: { reason: "NO_COORDINATES", fromStep: incident.currentStep, toStep: 2, fromPhase: incident.timerPhase, toPhase: "UNOBSERVED" },
    occurredAt: now,
  });

  const assigneeCount = await notifyUnobserved(ctx, deps.alert, incident);
  await enqueueUnobservedTimer(ctx, deps.alert, incident, dueAt);
  deps.logger.warn("상태를 볼 수 없음으로 들어감", { traceId: incident.traceId, incidentId: incident.id, assigneeCount });
  return { kind: "CHANGED", change: changeOf(incident, "NOTIFYING_2ND", 2, now) };
}

/** 1·2차 담당자에게 각자의 순서(`step`)로 `INCIDENT_UNOBSERVED`를 보냅니다. 보낸 수를 돌려줍니다. */
async function notifyUnobserved(ctx: OutboxContext, alert: Pick<UnobservedConfig, "unobserved_action_sec">, incident: IncidentRow): Promise<number> {
  const { tx } = ctx;
  const [recipient] = await tx.select({ name: recipients.name }).from(recipients).where(eq(recipients.id, incident.recipientId)).limit(1);
  const content = renderIncidentNotification("UNOBSERVED", { recipientName: recipient?.name ?? "", unobservedActionSec: alert.unobserved_action_sec });
  const assignees = await tx
    .select({ userId: recipientAssignments.userId, priority: recipientAssignments.alertPriority })
    .from(recipientAssignments)
    .where(and(eq(recipientAssignments.recipientId, incident.recipientId), inArray(recipientAssignments.alertPriority, [1, 2])))
    .orderBy(asc(recipientAssignments.alertPriority));
  for (const { userId, priority } of assignees) {
    await requestIncidentNotification(ctx, {
      incidentId: incident.id,
      userId,
      type: INCIDENT_NOTIFICATION_TYPES.UNOBSERVED,
      step: priority as Step,
      target: "ASSIGNEE",
      ...content,
      traceId: incident.traceId,
    });
  }
  return assignees.length;
}

/** `UNOBSERVED` 타이머. 이 사건의 `UNOBSERVED` 이력 수로 `seq`를 붙여 다시 등록해도 중복 방지 키가 겹치지 않게 합니다. 이력을 남긴 뒤에 부릅니다. */
async function enqueueUnobservedTimer(ctx: OutboxContext, alert: Pick<UnobservedConfig, "unobserved_action_sec">, incident: IncidentRow, dueAt: Date): Promise<void> {
  await enqueueEscalationTimer(ctx, {
    incidentId: incident.id,
    traceId: incident.traceId,
    step: 2,
    phase: "UNOBSERVED",
    dueAt,
    delaySec: alert.unobserved_action_sec,
    seq: (await unobservedCount(ctx, incident.id)) - 1,
  });
}

function isEnterable(incident: IncidentRow): boolean {
  return (
    incident.type === "FALL" &&
    (CHAIN_ACTIVE_STATUSES as readonly string[]).includes(incident.status) &&
    incident.timerPhase !== null &&
    (UNOBSERVED_FROM_PHASES as readonly string[]).includes(incident.timerPhase) &&
    isUnobservedCandidate(incident)
  );
}

/**
 * 좌표가 다시 들어와 풉니다(F-ESC-10 4번, "풀린 뒤"). 상태는 `NOTIFYING_2ND` 그대로, 다음 동작 `ACTION`, 마감 지금 + 2차 조치 제한시간.
 * 조치 타이머도 다시 등록합니다. 같은 단계·종류를 다시 넣으므로 들어간 횟수를 `seq`로 붙입니다.
 */
export async function releaseUnobserved(ctx: OutboxContext, deps: { alert: UnobservedConfig; logger: Logger }, incidentId: string): Promise<UnobservedTransition> {
  const { tx } = ctx;
  const [incident] = await tx.select().from(incidents).where(eq(incidents.id, incidentId)).for("update");
  if (!incident || incident.status !== "NOTIFYING_2ND" || incident.timerPhase !== "UNOBSERVED") {
    return { kind: "NO_CHANGE", reason: "NOT_UNOBSERVED" };
  }
  const now = await dbNow(tx);
  const dueAt = secondsAfter(now, deps.alert.action_timeout_sec);
  const changed = await tx
    .update(incidents)
    .set({ timerPhase: "ACTION", timerDueAt: dueAt })
    .where(and(eq(incidents.id, incident.id), eq(incidents.status, "NOTIFYING_2ND"), eq(incidents.timerPhase, "UNOBSERVED")))
    .returning({ id: incidents.id });
  if (changed.length === 0) {
    return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
  }
  await recordIncidentEvent(tx, { incidentId: incident.id, kind: "UNOBSERVED", detail: { reason: "OBSERVED_AGAIN", fromPhase: "UNOBSERVED", toPhase: "ACTION" }, occurredAt: now });
  await enqueueEscalationTimer(ctx, {
    incidentId: incident.id,
    traceId: incident.traceId,
    step: 2,
    phase: "ACTION",
    dueAt,
    delaySec: deps.alert.action_timeout_sec,
    seq: await unobservedCount(ctx, incident.id),
  });
  deps.logger.info("좌표가 다시 들어와 상태를 볼 수 없음이 풀림", { traceId: incident.traceId, incidentId: incident.id });
  return { kind: "CHANGED", change: changeOf(incident, "NOTIFYING_2ND", 2, now) };
}

export type StateConfirmationResult = { kind: "CONFIRMED"; change: IncidentChange; timerDueAt: Date } | { kind: "NOT_UNOBSERVED" };

/**
 * "상태 확인됨"(F-ESC-10 4번, G-58). 부르는 쪽(API)이 사건 행을 잠그고 1·2차 담당자인지 확인한 뒤 같은 트랜잭션에서 부릅니다.
 * "상태를 볼 수 없음"인 사건만 `RECOVERY_PENDING`으로 바꿔 체인을 멈춥니다. 회복 통보는 보내지 않습니다.
 */
export async function confirmIncidentState(
  ctx: OutboxContext,
  deps: { alert: Pick<UnobservedConfig, "recovery_renotice_min"> },
  input: { incident: Pick<IncidentRow, "id" | "recipientId" | "traceId">; userId: string; now: Date },
): Promise<StateConfirmationResult> {
  const { tx } = ctx;
  const { incident, now } = input;
  const timerDueAt = secondsAfter(now, deps.alert.recovery_renotice_min * 60);
  const changed = await tx
    .update(incidents)
    .set({ status: "RECOVERY_PENDING", chainStoppedAt: now, timerPhase: "RECOVERY_RENOTICE", timerDueAt })
    .where(and(eq(incidents.id, incident.id), eq(incidents.status, "NOTIFYING_2ND"), eq(incidents.timerPhase, "UNOBSERVED"), isNull(incidents.chainStoppedAt)))
    .returning({ id: incidents.id });
  if (changed.length === 0) {
    return { kind: "NOT_UNOBSERVED" };
  }
  await recordIncidentEvent(tx, {
    incidentId: incident.id,
    kind: "UNOBSERVED",
    detail: { reason: "STATE_CONFIRMED", fromPhase: "UNOBSERVED", toPhase: "RECOVERY_RENOTICE" },
    occurredAt: now,
  });
  return { kind: "CONFIRMED", change: changeOf(incident, "RECOVERY_PENDING", 2, now), timerDueAt };
}

/** 마감이 지나도록 조치가 없을 때 쓸 119 접수(사유 `UNOBSERVED`). 커밋한 뒤 부릅니다. */
export type ReportUnobserved = (incident: { id: string; traceId: string }) => Promise<void>;

/**
 * `UNOBSERVED` 처리기(F-ESC-10 3번). 마감이 지나도록 조치·풀림이 없으면 재확인 없이 119로 넘깁니다.
 * 접수는 외부 호출이라 커밋한 뒤에 부르고, 그 전에 멈추면 짧은 마감으로 이 처리기가 다시 불리게 둡니다.
 * 장애로 마감에서 `alert.stale_message_min` 넘게 늦었으면 119로 가지 않고 알림을 다시 보내 기다림을 처음부터 잽니다(F-ESC-08 2·3번:
 * 늦은 메시지만 보고 119로 넘기는 지름길을 막음). 그 사이 감지 폰이 다시 붙으면 좌표로 풀립니다.
 */
export function createUnobservedHandlers(deps: {
  reportUnobserved: ReportUnobserved;
  /** `call_retry_safety_sec`: 119 접수가 멈췄을 때 이 마감에 다시 깨우는 여유(초). 정상이면 접수 공통 함수가 다음 동작을 바꿉니다. */
  alert: Pick<UnobservedConfig, "unobserved_action_sec"> & Pick<DetectionConfig["alert"], "stale_message_min" | "call_retry_safety_sec">;
  logger: Logger;
}): EscalationPhaseRegistry {
  return {
    UNOBSERVED: async ({ ctx, incident, now }: PhaseHandlerInput): Promise<PhaseHandlerResult> => {
      if (incident.status !== "NOTIFYING_2ND") {
        return { kind: "NO_CHANGE", reason: "NOT_IN_STEP" };
      }
      if (incident.timerDueAt !== null && now.getTime() - incident.timerDueAt.getTime() > deps.alert.stale_message_min * 60 * 1000) {
        return restartUnobserved(ctx, deps, incident, now);
      }
      const changed = await ctx.tx
        .update(incidents)
        .set({ timerDueAt: secondsAfter(now, deps.alert.call_retry_safety_sec) })
        .where(and(eq(incidents.id, incident.id), eq(incidents.status, "NOTIFYING_2ND"), eq(incidents.timerPhase, "UNOBSERVED")))
        .returning({ id: incidents.id });
      if (changed.length === 0) {
        return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
      }
      deps.logger.warn("상태를 볼 수 없음 마감까지 조치가 없어 119 접수로 넘김", { traceId: incident.traceId, incidentId: incident.id });
      return {
        kind: "ADVANCED",
        change: changeOf(incident, "NOTIFYING_2ND", 2, now),
        afterCommit: () => deps.reportUnobserved({ id: incident.id, traceId: incident.traceId }),
      };
    },
  };
}

async function restartUnobserved(
  ctx: OutboxContext,
  deps: { alert: Pick<UnobservedConfig, "unobserved_action_sec">; logger: Logger },
  incident: IncidentRow,
  now: Date,
): Promise<PhaseHandlerResult> {
  const dueAt = secondsAfter(now, deps.alert.unobserved_action_sec);
  const changed = await ctx.tx
    .update(incidents)
    .set({ timerDueAt: dueAt })
    .where(and(eq(incidents.id, incident.id), eq(incidents.status, "NOTIFYING_2ND"), eq(incidents.timerPhase, "UNOBSERVED")))
    .returning({ id: incidents.id });
  if (changed.length === 0) {
    return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
  }
  await recordIncidentEvent(ctx.tx, { incidentId: incident.id, kind: "UNOBSERVED", detail: { reason: "STALE", fromPhase: "UNOBSERVED", toPhase: "UNOBSERVED" }, occurredAt: now });
  const assigneeCount = await notifyUnobserved(ctx, deps.alert, incident);
  await enqueueUnobservedTimer(ctx, deps.alert, incident, dueAt);
  deps.logger.warn("늦어진 상태를 볼 수 없음 마감이라 119 대신 알림을 다시 보냄", { traceId: incident.traceId, incidentId: incident.id, assigneeCount });
  return { kind: "ADVANCED", change: changeOf(incident, "NOTIFYING_2ND", 2, now) };
}

export interface UnobservedCheckDeps {
  db: OutboxDatabase;
  outbox: Pick<Outbox, "transaction">;
  redis: RedisLike;
  alert: UnobservedConfig;
  logger: Logger;
  /** 서버가 켜진 뒤 유예 중인지(`isWithinStartupGrace(device.offline_threshold_sec)`). 유예 중에는 들어가지 않고 풀기만 합니다. */
  isWithinGrace: () => boolean;
  notifyIncidentUpdated?: NotifyIncidentUpdated;
  /** 좌표 시각과 비교할 지금(ms). 생략하면 Redis 서버 시각(`redis.time()`)입니다. 좌표의 받은 시각도 API가 Redis 시각으로 찍으므로 같은 시계로 잽니다. */
  nowMs?: () => Promise<number>;
}

export interface UnobservedCheckResult {
  entered: number;
  released: number;
  failed: number;
}

/** 점검 한 번: 들어갈 사건과 풀 사건을 찾아 사건마다 따로 트랜잭션으로 바꿉니다. */
export async function runUnobservedCheck(deps: UnobservedCheckDeps): Promise<UnobservedCheckResult> {
  const result: UnobservedCheckResult = { entered: 0, released: 0, failed: 0 };
  const nowMs = await (deps.nowMs ?? (() => deps.redis.time()))();
  const rows = await deps.db
    .select({ id: incidents.id, timerPhase: incidents.timerPhase, receivedAt: incidents.receivedAt, type: incidents.type, mockFallScenario: incidents.mockFallScenario })
    .from(incidents)
    .where(and(inArray(incidents.status, [...CHAIN_ACTIVE_STATUSES]), inArray(incidents.timerPhase, [...UNOBSERVED_FROM_PHASES, "UNOBSERVED"]), eq(incidents.type, "FALL")));

  for (const row of rows) {
    try {
      const cameras = await readCameraPresence(deps.redis, row.id);
      let transition: UnobservedTransition | null = null;
      if (row.timerPhase === "UNOBSERVED") {
        if (isObservedAgain(cameras, nowMs, deps.alert.unobserved_release_sec, deps.alert.unobserved_frame_gap_sec * 1000)) {
          transition = await deps.outbox.transaction((ctx) => releaseUnobserved(ctx, deps, row.id));
          if (transition.kind === "CHANGED") result.released += 1;
        }
      } else if (
        !deps.isWithinGrace() &&
        isUnobservedCandidate(row) &&
        isUnobserved(cameras, row.receivedAt.getTime(), nowMs, deps.alert.unobserved_confirm_sec) &&
        !hasFreshVisibleSummary(await readPostureSummaries(deps.redis, row.id), nowMs, deps.alert.recheck_summary_stale_sec)
      ) {
        transition = await deps.outbox.transaction((ctx) => enterUnobserved(ctx, deps, row.id));
        if (transition.kind === "CHANGED") result.entered += 1;
      }
      if (transition?.kind === "CHANGED" && deps.notifyIncidentUpdated) {
        await deps.notifyIncidentUpdated({ ...transition.change, isNew: false });
      }
    } catch (error) {
      result.failed += 1;
      deps.logger.error("상태를 볼 수 없음 점검에서 사건 처리 실패, 다음 점검에서 다시 함", { incidentId: row.id, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  }
  return result;
}

/** `alert.unobserved_check_interval_sec`마다 점검합니다. 앞 점검이 끝나지 않았으면 이번 차례는 건너뜁니다. */
export function startUnobservedDetector(deps: UnobservedCheckDeps & { alert: Pick<DetectionConfig["alert"], "unobserved_check_interval_sec"> }): { stop(): Promise<void> } {
  let isRunning = false;
  let current: Promise<void> = Promise.resolve();
  const tick = (): void => {
    if (isRunning) {
      return;
    }
    isRunning = true;
    current = runUnobservedCheck(deps)
      .then(() => undefined)
      .catch((error: unknown) => {
        deps.logger.error("상태를 볼 수 없음 점검 실패", { reason: error instanceof Error ? error.name : "UNKNOWN" });
      })
      .finally(() => {
        isRunning = false;
      });
  };
  const timer = setInterval(tick, deps.alert.unobserved_check_interval_sec * 1000);
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      await current;
    },
  };
}
