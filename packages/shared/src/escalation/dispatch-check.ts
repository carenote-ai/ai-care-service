import type { DispatchCheckReply, Step } from "@ai-care/contracts";
import { and, count, desc, eq } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";
import { emergencyCalls, incidentEvents, incidents } from "../db/schema/index.js";
import { recordIncidentEvent } from "../incident/incident-events.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { INCIDENT_NOTIFICATION_TYPES, renderIncidentNotification } from "../incident/notification-templates.js";
import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import type { DbExecutor, OutboxContext } from "../queue/outbox.js";
import { CALL_HOLD_ALERT_NOTIFICATIONS_KEY } from "./call-gate.js";
import { recipientNameOf } from "./close-check.js";
import { findAlertAssignees } from "./first-step.js";
import { mockFallRecheckVerdict } from "./mock-fall.js";
import type { EscalationPhaseHandler, EscalationPhaseRegistry, IncidentRow, PhaseHandlerInput, PhaseHandlerResult } from "./phase-registry.js";
import { beginRecheck, type RecheckRequester, type RecheckVerdict } from "./recheck.js";
import { enqueueEscalationTimer, secondsAfter } from "./timers.js";

// 출동 뒤 도착 확인 (명세 03 F-INC-11, 이슈 #135 할 일 4~6).
// "현장 출동"(`ON_SITE`)으로 사건을 `RESOLVED`로 끝낸 뒤에도 소식이 없으면 시스템이 이어받습니다. 새 사건 상태는 두지 않고 다음 동작으로만 이어 갑니다.
//
// 1. 시작(`startDispatchCheck`): 조치가 사건을 끝낸 같은 트랜잭션에서 다음 동작 `DISPATCH_CHECK`, 마감 지금 + `incident.dispatch_check_min`(30분).
//    30분은 SQS 지연 한도(15분)를 넘어 타이머 메시지를 넣지 않고 주기 점검(F-ESC-09)이 마감을 봅니다(명세 F-INC-11 "주기 점검이 다룸").
// 2. 마감(`DISPATCH_CHECK` 처리기): 결과 입력(`outcome`, F-INC-04)이 있거나 119 접수 기록이 있으면 끝냅니다(5번: 119 신고로 끝난 사건은 대상 아님).
//    물을 차례면 조치한 본인(`closed_by`)에게 긴급 `DISPATCH_CHECK` "도착하셨나요?"를 보내고 마감을 지금 + `incident.dispatch_reply_min`(5분)으로 둡니다.
//    답을 기다리던 마감이면(답 없음) 119 보류로 갑니다. "가는 중"으로 다시 물은 횟수(`dispatch_check_count`)가 `DISPATCH_REASK_MAX_COUNT`를 넘었으면
//    묻지 않고 119 보류로 갑니다(명세 v0.14 F-INC-11 2번, 부록 B 138번: 처음까지 모두 3번 묻고, 세 번째로 다시 물을 때가 되면 묻지 않음).
// 3. 답(`replyDispatchCheck`, API): "도착함"이면 끝내고(앱이 결과 입력으로 감), "가는 중"이면 횟수를 하나 늘리고 30분 뒤 다시 묻고, "못 감"이면 바로 119 보류.
// 4. 119 보류(`enterDispatchHold`): 다음 동작 `CALL_HOLD`, `call_hold_reason` `DISPATCH_NO_REPLY`, 마감 지금 + `alert.call_hold_wait_min`.
//    1·2차 동시 긴급 알림(`INCIDENT_STEP`, `step` 2, 119 보류 문구, G-59)과 운영 알림(`CALL_HOLD_ENTERED`, 사유 `DISPATCH_NO_REPLY`).
// 5. 보류 끝(`CALL_HOLD` 처리기의 `DISPATCH_NO_REPLY` 갈래): 재확인(#105의 `beginRecheck`)을 합니다. 재확인 결과(`RECHECK` 처리기의 같은 갈래):
//    - 누움(위험 지속): 119(모의). 사건 상태는 `RESOLVED` 그대로, 접수 공통 함수로 접수 기록과 호출만 합니다(사유 `NO_RESPONSE`, G-66).
//      "119 신고됨"은 접수 공통 함수가 1·2차와 보호자에게 보냅니다.
//    - 앉음·섬(회복, 회복 시간을 아직 채우지 못한 앉음·섬 포함): 출동 확인을 끝내고 조치한 본인에게 결과 입력만 일반 알림으로 요청합니다.
//    - 화면에 보이지 않음(그 밖의 판정 불가): 119 없이 2차에게 긴급 알림, 운영에 알림. 담당자가 병원에 모시고 간 경우일 수 있습니다.
//
// 사건 이력은 `DISPATCH_CHECK` 한 종류에 `detail.stage`로 단계를 남깁니다: `STARTED` → `ASKED` → `REPLIED` …, 끝은 `ENDED`.
// 보류·재확인은 #105와 같은 `CALL_HOLD`·`RECHECK` 이력을 씁니다(`detail.dispatch` 참).

/** 출동 확인에서 쓰는 설정 */
export interface DispatchCheckConfig {
  incident: Pick<DetectionConfig["incident"], "dispatch_check_min" | "dispatch_reply_min">;
  alert: Pick<DetectionConfig["alert"], "call_hold_wait_min" | "recheck_sec">;
}

/**
 * "가는 중"으로 다시 묻는 최대 횟수(명세 v0.14 F-INC-11 2번 "다시 묻기는 2번까지", 부록 B 138번).
 * 명세가 정한 규칙이라 설정 키가 없습니다. 키가 필요하면 PR 본문에 적은 대로 설정 반영 PR에서 옮깁니다.
 */
export const DISPATCH_REASK_MAX_COUNT = 2;

export type DispatchCheckStage = "STARTED" | "ASKED" | "REPLIED" | "ENDED";

/** 조치로 닫힌 사건이 출동 확인의 대상인지(F-INC-11 1번): "현장 출동"으로 `RESOLVED`. */
export function isDispatchCheckTarget(input: { actionType: string; toStatus: string }): boolean {
  return input.actionType === "ON_SITE" && input.toStatus === "RESOLVED";
}

const stepOf = (incident: Pick<IncidentRow, "currentStep">): Step | null => (incident.currentStep === 1 || incident.currentStep === 2 ? incident.currentStep : null);

const changeOf = (incident: IncidentRow, now: Date) => ({
  incidentId: incident.id,
  recipientId: incident.recipientId,
  status: incident.status,
  step: stepOf(incident),
  updatedAt: now,
  traceId: incident.traceId,
});

/** 출동 확인을 시작합니다. 사건을 `RESOLVED`로 끝낸 트랜잭션 안에서 부릅니다. 바뀐 행이 없으면 null입니다. */
export async function startDispatchCheck(
  ctx: OutboxContext,
  config: Pick<DispatchCheckConfig, "incident">,
  incident: Pick<IncidentRow, "id">,
  now: Date,
): Promise<{ dueAt: Date } | null> {
  const dueAt = secondsAfter(now, config.incident.dispatch_check_min * 60);
  const changed = await ctx.tx
    .update(incidents)
    .set({ timerPhase: "DISPATCH_CHECK", timerDueAt: dueAt, dispatchCheckCount: 0 })
    .where(and(eq(incidents.id, incident.id), eq(incidents.status, "RESOLVED")))
    .returning({ id: incidents.id });
  if (changed.length === 0) {
    return null;
  }
  await recordIncidentEvent(ctx.tx, { incidentId: incident.id, kind: "DISPATCH_CHECK", detail: { stage: "STARTED" satisfies DispatchCheckStage, dueAt: dueAt.toISOString() }, occurredAt: now });
  return { dueAt };
}

/** 이 사건의 출동 확인 이력 가운데 가장 나중 단계. 없으면 null. */
export async function lastDispatchStage(db: Pick<DbExecutor, "select">, incidentId: string): Promise<DispatchCheckStage | null> {
  const [row] = await db
    .select({ detail: incidentEvents.detail })
    .from(incidentEvents)
    .where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, "DISPATCH_CHECK")))
    .orderBy(desc(incidentEvents.occurredAt), desc(incidentEvents.id))
    .limit(1);
  const stage = (row?.detail as Record<string, unknown> | null | undefined)?.stage;
  return typeof stage === "string" ? (stage as DispatchCheckStage) : null;
}

async function hasEmergencyCall(db: Pick<DbExecutor, "select">, incidentId: string): Promise<boolean> {
  const rows = await db.select({ id: emergencyCalls.id }).from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId)).limit(1);
  return rows.length > 0;
}

export interface DispatchHoldDeps {
  config: DispatchCheckConfig;
  logger: Logger;
  sendOpsAlert: SendOpsAlert;
}

/** 출동 확인의 119 보류(4번). 사건이 `RESOLVED`이고 다음 동작이 `DISPATCH_CHECK`일 때만 바꿉니다. 바뀐 행이 없으면 null. 커밋한 뒤 할 일을 돌려줍니다. */
export async function enterDispatchHold(
  ctx: OutboxContext,
  deps: DispatchHoldDeps,
  incident: IncidentRow,
  now: Date,
  cause: "NO_REPLY" | "CANNOT_GO" | "REASK_LIMIT",
): Promise<(() => Promise<void>) | null> {
  const { config, logger } = deps;
  const waitSec = config.alert.call_hold_wait_min * 60;
  const dueAt = secondsAfter(now, waitSec);
  const changed = await ctx.tx
    .update(incidents)
    .set({ callHoldReason: "DISPATCH_NO_REPLY", timerPhase: "CALL_HOLD", timerDueAt: dueAt })
    .where(and(eq(incidents.id, incident.id), eq(incidents.status, "RESOLVED"), eq(incidents.timerPhase, "DISPATCH_CHECK")))
    .returning({ id: incidents.id });
  if (changed.length === 0) {
    return null;
  }
  const { first, second } = await findAlertAssignees(ctx.tx, incident.recipientId);
  const text = renderIncidentNotification("HOLD_119", { recipientName: await recipientNameOf(ctx.tx, incident.recipientId), holdWaitMin: config.alert.call_hold_wait_min });
  const holdAlertIds: string[] = [];
  for (const userId of [...new Set([first, second].filter((u): u is string => u !== null))]) {
    const { notificationId } = await requestIncidentNotification(ctx, {
      incidentId: incident.id,
      userId,
      type: INCIDENT_NOTIFICATION_TYPES.HOLD_119,
      step: 2,
      target: "ASSIGNEE",
      ...text,
      traceId: incident.traceId,
    });
    holdAlertIds.push(notificationId);
  }
  await recordIncidentEvent(ctx.tx, { incidentId: incident.id, kind: "DISPATCH_CHECK", detail: { stage: "ENDED" satisfies DispatchCheckStage, result: "CALL_HOLD", cause }, occurredAt: now });
  await recordIncidentEvent(ctx.tx, {
    incidentId: incident.id,
    kind: "CALL_HOLD",
    detail: { reason: "DISPATCH_NO_REPLY", reasons: ["DISPATCH_NO_REPLY"], cause, dispatch: true, waitMin: config.alert.call_hold_wait_min, [CALL_HOLD_ALERT_NOTIFICATIONS_KEY]: holdAlertIds },
    occurredAt: now,
  });
  // 체인의 119 보류(`call-gate.ts`)가 같은 사건에 `seq` 0을 썼을 수 있어, 이 사건의 보류 이력 수로 중복 방지 키를 가릅니다.
  const [holds] = await ctx.tx
    .select({ n: count() })
    .from(incidentEvents)
    .where(and(eq(incidentEvents.incidentId, incident.id), eq(incidentEvents.kind, "CALL_HOLD")));
  const step: Step = 2;
  await enqueueEscalationTimer(ctx, { incidentId: incident.id, traceId: incident.traceId, step, phase: "CALL_HOLD", dueAt, delaySec: waitSec, seq: Number(holds?.n ?? 1) });
  logger.info("출동 확인: 답이 없어 119 보류에 들어감", { traceId: incident.traceId, incidentId: incident.id, cause, alertCount: holdAlertIds.length });
  return async () => {
    try {
      await deps.sendOpsAlert({
        kind: "CALL_HOLD_ENTERED",
        subjectId: incident.id,
        messageType: null,
        stage: 2,
        reason: "DISPATCH_NO_REPLY",
        // 같은 사건이 체인에서 이미 119 보류를 거쳤어도 이 보류를 따로 한 번 알립니다.
        discriminator: "DISPATCH",
        traceId: incident.traceId,
      });
    } catch (error) {
      logger.error("출동 확인 119 보류의 운영 알림 실패", { traceId: incident.traceId, incidentId: incident.id, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  };
}

/** 출동 확인을 끝냅니다(다음 동작 비움). 지금 다음 동작이 `phase`일 때만. */
async function endDispatchPhase(ctx: OutboxContext, incident: IncidentRow, phase: "DISPATCH_CHECK" | "RECHECK"): Promise<boolean> {
  const changed = await ctx.tx
    .update(incidents)
    .set({ timerPhase: null, timerDueAt: null })
    .where(and(eq(incidents.id, incident.id), eq(incidents.timerPhase, phase)))
    .returning({ id: incidents.id });
  return changed.length > 0;
}

export type DispatchReplyResult =
  | { kind: "ACCEPTED"; nextCheckAt: Date | null; afterCommit: (() => Promise<void>) | null }
  /** 기다리는 질문이 없음(답 시간이 지남, 이미 답함, 출동 확인이 끝남) */
  | { kind: "NOT_PENDING" };

/**
 * 도착 확인의 답(3번). 부르는 쪽(API)이 사건 행을 `FOR UPDATE`로 잠그고, 답하는 사람이 조치한 본인인지 먼저 확인합니다.
 * 다음 동작이 `DISPATCH_CHECK`이고 가장 나중 출동 확인 이력이 `ASKED`일 때만 받습니다.
 */
export async function replyDispatchCheck(ctx: OutboxContext, deps: DispatchHoldDeps, incident: IncidentRow, reply: DispatchCheckReply, now: Date): Promise<DispatchReplyResult> {
  const { config } = deps;
  if (incident.status !== "RESOLVED" || incident.timerPhase !== "DISPATCH_CHECK" || (await lastDispatchStage(ctx.tx, incident.id)) !== "ASKED") {
    return { kind: "NOT_PENDING" };
  }
  await recordIncidentEvent(ctx.tx, { incidentId: incident.id, kind: "DISPATCH_CHECK", detail: { stage: "REPLIED" satisfies DispatchCheckStage, reply, count: incident.dispatchCheckCount }, occurredAt: now });
  switch (reply) {
    case "ARRIVED": {
      await endDispatchPhase(ctx, incident, "DISPATCH_CHECK");
      await recordIncidentEvent(ctx.tx, { incidentId: incident.id, kind: "DISPATCH_CHECK", detail: { stage: "ENDED" satisfies DispatchCheckStage, result: "ARRIVED" }, occurredAt: now });
      return { kind: "ACCEPTED", nextCheckAt: null, afterCommit: null };
    }
    case "ON_THE_WAY": {
      const nextCheckAt = secondsAfter(now, config.incident.dispatch_check_min * 60);
      await ctx.tx
        .update(incidents)
        .set({ dispatchCheckCount: incident.dispatchCheckCount + 1, timerDueAt: nextCheckAt })
        .where(and(eq(incidents.id, incident.id), eq(incidents.timerPhase, "DISPATCH_CHECK")));
      return { kind: "ACCEPTED", nextCheckAt, afterCommit: null };
    }
    case "CANNOT_GO": {
      const afterCommit = await enterDispatchHold(ctx, deps, incident, now, "CANNOT_GO");
      return { kind: "ACCEPTED", nextCheckAt: null, afterCommit };
    }
  }
}

export interface DispatchCheckHandlerDeps extends DispatchHoldDeps {
  requester: RecheckRequester;
  /**
   * 출동 확인 끝의 119(모의). 커밋한 뒤 부릅니다. 접수 공통 함수(#104)를 사유 `NO_RESPONSE`, 닫힌 사건 허용(`isClosedAllowed`)으로 부릅니다(G-66).
   * 던지지 않게 감싸서 부릅니다.
   */
  reportDispatch119: (incident: { id: string; traceId: string }) => Promise<void>;
  /**
   * 보류 끝 재확인을 시작할 때 사건 모드를 다시 켭니다(명세 F-INC-07 1번, 이슈 #135 할 일 5). 커밋한 뒤 부르고 던지지 않습니다.
   * 감지 기기가 이미 사건 모드면 같은 지시를 한 번 더 받을 뿐입니다. 없으면 보내지 않습니다(시험).
   */
  startIncidentMode?: (input: { incidentId: string; recipientId: string; traceId: string }) => Promise<void>;
}

const isDispatchHold = (incident: IncidentRow) => incident.status === "RESOLVED" && incident.callHoldReason === "DISPATCH_NO_REPLY";

/** 재확인 결과가 앉음·섬인지: 회복이거나, 앉음·섬이지만 회복 시간을 아직 채우지 못함(F-INC-11 4번 "앉거나 서 있으면"). */
const isUprightVerdict = (verdict: RecheckVerdict) => verdict.result === "RECOVERED" || verdict.reason === "RECOVERING";

/**
 * 등록표에 `DISPATCH_CHECK`를 더하고, `CALL_HOLD`·`RECHECK` 처리기에 출동 확인 갈래(`call_hold_reason` `DISPATCH_NO_REPLY`인 `RESOLVED` 사건)를 씌웁니다.
 * 그 밖의 사건은 원래 처리기(#105)에 그대로 넘깁니다.
 */
export function withDispatchCheck(registry: EscalationPhaseRegistry, deps: DispatchCheckHandlerDeps): EscalationPhaseRegistry {
  const { config, logger, requester, sendOpsAlert } = deps;

  async function dispatchCheck({ ctx, incident, now }: PhaseHandlerInput): Promise<PhaseHandlerResult> {
    const fields = { traceId: incident.traceId, incidentId: incident.id };
    if (incident.status !== "RESOLVED" || incident.outcome !== null || (await hasEmergencyCall(ctx.tx, incident.id))) {
      // 결과를 입력했거나, 119 신고로 끝났거나, 사건이 바뀜: 묻지 않고 끝냅니다.
      if (!(await endDispatchPhase(ctx, incident, "DISPATCH_CHECK"))) {
        return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
      }
      const reason = incident.status !== "RESOLVED" ? "NOT_RESOLVED" : incident.outcome !== null ? "OUTCOME_RECORDED" : "CALL_119";
      await recordIncidentEvent(ctx.tx, { incidentId: incident.id, kind: "DISPATCH_CHECK", detail: { stage: "ENDED" satisfies DispatchCheckStage, result: reason }, occurredAt: now });
      logger.info("출동 확인: 묻지 않고 끝냄", { ...fields, reason });
      return { kind: "ADVANCED", change: changeOf(incident, now) };
    }
    const stage = await lastDispatchStage(ctx.tx, incident.id);
    if (stage === "ASKED") {
      // 답을 기다리던 마감이 지남(3번 "5분 안에 답이 없으면").
      const afterCommit = await enterDispatchHold(ctx, deps, incident, now, "NO_REPLY");
      return afterCommit ? { kind: "ADVANCED", change: changeOf(incident, now), afterCommit } : { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
    }
    if (incident.dispatchCheckCount > DISPATCH_REASK_MAX_COUNT) {
      // 세 번째로 다시 물을 때가 됨: 묻지 않고 119 보류(2번).
      const afterCommit = await enterDispatchHold(ctx, deps, incident, now, "REASK_LIMIT");
      return afterCommit ? { kind: "ADVANCED", change: changeOf(incident, now), afterCommit } : { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
    }
    if (incident.closedBy === null) {
      await endDispatchPhase(ctx, incident, "DISPATCH_CHECK");
      await recordIncidentEvent(ctx.tx, { incidentId: incident.id, kind: "DISPATCH_CHECK", detail: { stage: "ENDED" satisfies DispatchCheckStage, result: "NO_ACTOR" }, occurredAt: now });
      logger.warn("출동 확인: 조치한 사람을 알 수 없어 묻지 않음", fields);
      return { kind: "ADVANCED", change: changeOf(incident, now) };
    }
    const replyDueAt = secondsAfter(now, config.incident.dispatch_reply_min * 60);
    const changed = await ctx.tx
      .update(incidents)
      .set({ timerDueAt: replyDueAt })
      .where(and(eq(incidents.id, incident.id), eq(incidents.timerPhase, "DISPATCH_CHECK")))
      .returning({ id: incidents.id });
    if (changed.length === 0) {
      return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
    }
    const text = renderIncidentNotification("DISPATCH_CHECK", { recipientName: await recipientNameOf(ctx.tx, incident.recipientId) });
    const { notificationId } = await requestIncidentNotification(ctx, {
      incidentId: incident.id,
      userId: incident.closedBy,
      type: INCIDENT_NOTIFICATION_TYPES.DISPATCH_CHECK,
      step: null,
      target: "ASSIGNEE",
      ...text,
      traceId: incident.traceId,
    });
    await recordIncidentEvent(ctx.tx, {
      incidentId: incident.id,
      kind: "DISPATCH_CHECK",
      detail: { stage: "ASKED" satisfies DispatchCheckStage, count: incident.dispatchCheckCount, notificationId, replyDueAt: replyDueAt.toISOString() },
      occurredAt: now,
    });
    // 묻는 차례마다 `seq`가 다릅니다(처음 0, 다시 물을 때 1·2).
    await enqueueEscalationTimer(ctx, {
      incidentId: incident.id,
      traceId: incident.traceId,
      step: stepOf(incident) ?? 1,
      phase: "DISPATCH_CHECK",
      dueAt: replyDueAt,
      delaySec: config.incident.dispatch_reply_min * 60,
      seq: incident.dispatchCheckCount,
    });
    logger.info("출동 확인: 도착을 물음", { ...fields, count: incident.dispatchCheckCount });
    return { kind: "ADVANCED", change: changeOf(incident, now) };
  }

  /** 출동 확인의 119 보류 끝: 재확인을 시작합니다(5번). */
  async function holdEnd({ ctx, incident, now }: PhaseHandlerInput): Promise<PhaseHandlerResult> {
    await recordIncidentEvent(ctx.tx, { incidentId: incident.id, kind: "STEP_CHANGED", detail: { reason: "DISPATCH_HOLD_END", step: 2, fromPhase: "CALL_HOLD", toPhase: "RECHECK", dispatch: true }, occurredAt: now });
    const started = await beginRecheck(ctx, { alert: config.alert, requester }, incident, now, {
      condition: and(eq(incidents.status, "RESOLVED"), eq(incidents.callHoldReason, "DISPATCH_NO_REPLY"), eq(incidents.timerPhase, "CALL_HOLD")),
      isRetry: false,
    });
    if (!started) {
      throw new Error("출동 확인 보류 끝의 재확인을 시작하지 못함");
    }
    logger.info("출동 확인: 119 보류가 끝나 재확인을 시작함", { traceId: incident.traceId, incidentId: incident.id });
    return {
      kind: "ADVANCED",
      change: changeOf(incident, now),
      afterCommit: async () => {
        await deps.startIncidentMode?.({ incidentId: incident.id, recipientId: incident.recipientId, traceId: incident.traceId });
        await started.afterCommit();
      },
    };
  }

  /** 출동 확인 보류 끝 재확인의 결과(5번). */
  async function recheckResult({ ctx, incident, now }: PhaseHandlerInput): Promise<PhaseHandlerResult> {
    const fields = { traceId: incident.traceId, incidentId: incident.id };
    const verdict = mockFallRecheckVerdict(incident) ?? (await requester.judge({ incidentId: incident.id, recheckRequestId: incident.recheckRequestId }));
    if (!(await endDispatchPhase(ctx, incident, "RECHECK"))) {
      return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
    }
    await ctx.tx.update(incidents).set({ recheckResult: verdict.result }).where(eq(incidents.id, incident.id));
    const end = () => requester.end({ incidentId: incident.id, traceId: incident.traceId });

    if (verdict.result === "DANGER_PERSISTS") {
      await recordIncidentEvent(ctx.tx, { incidentId: incident.id, kind: "RECHECK", detail: { result: verdict.result, reason: verdict.reason, recheckRequestId: incident.recheckRequestId, dispatch: true }, occurredAt: now });
      logger.info("출동 확인 재확인: 누움, 119로 넘김", fields);
      return {
        kind: "ADVANCED",
        change: changeOf(incident, now),
        afterCommit: async () => {
          await end();
          await deps.reportDispatch119({ id: incident.id, traceId: incident.traceId });
        },
      };
    }
    if (isUprightVerdict(verdict)) {
      // 결과 입력만 일반 알림으로 요청합니다.
      const requested = incident.closedBy
        ? await requestGeneralNotification(ctx, { userId: incident.closedBy, type: "DISPATCH_CHECK", reference: { kind: "incident", id: incident.id }, traceId: incident.traceId })
        : null;
      await recordIncidentEvent(ctx.tx, {
        incidentId: incident.id,
        kind: "RECHECK",
        detail: { result: verdict.result, reason: verdict.reason, recheckRequestId: incident.recheckRequestId, dispatch: true, outcomeRequestNotificationId: requested?.notificationId ?? null },
        occurredAt: now,
      });
      logger.info("출동 확인 재확인: 앉거나 서 있어 결과 입력만 요청함", fields);
      return { kind: "ADVANCED", change: changeOf(incident, now), afterCommit: end };
    }
    // 화면에 보이지 않음: 119 없이 2차와 운영에 알립니다.
    const { second } = await findAlertAssignees(ctx.tx, incident.recipientId);
    let notificationId: string | null = null;
    if (second !== null) {
      const text = renderIncidentNotification("DISPATCH_UNSEEN", { recipientName: await recipientNameOf(ctx.tx, incident.recipientId) });
      ({ notificationId } = await requestIncidentNotification(ctx, {
        incidentId: incident.id,
        userId: second,
        type: INCIDENT_NOTIFICATION_TYPES.DISPATCH_UNSEEN,
        step: null,
        target: "ASSIGNEE",
        ...text,
        traceId: incident.traceId,
      }));
    }
    await recordIncidentEvent(ctx.tx, {
      incidentId: incident.id,
      kind: "RECHECK",
      detail: { result: verdict.result, reason: verdict.reason, recheckRequestId: incident.recheckRequestId, dispatch: true, unseenNotificationId: notificationId },
      occurredAt: now,
    });
    logger.info("출동 확인 재확인: 화면에 보이지 않아 119 없이 2차와 운영에 알림", { ...fields, hasSecond: second !== null });
    return {
      kind: "ADVANCED",
      change: changeOf(incident, now),
      afterCommit: async () => {
        await end();
        try {
          await sendOpsAlert({
            kind: "AUTO_CALL_NOT_ELIGIBLE",
            subjectId: incident.id,
            messageType: null,
            stage: 2,
            reason: "DISPATCH_NOT_VISIBLE",
            discriminator: "DISPATCH",
            traceId: incident.traceId,
          });
        } catch (error) {
          logger.error("출동 확인 재확인의 운영 알림 실패", { ...fields, reason: error instanceof Error ? error.name : "UNKNOWN" });
        }
      },
    };
  }

  const wrap = (original: EscalationPhaseHandler | undefined, dispatch: EscalationPhaseHandler): EscalationPhaseHandler => async (input) => {
    if (isDispatchHold(input.incident)) {
      return dispatch(input);
    }
    return original ? original(input) : { kind: "NO_CHANGE", reason: "NOT_IN_STEP" };
  };

  if (registry.DISPATCH_CHECK) {
    throw new Error("단계별 처리기가 두 번 등록됨: DISPATCH_CHECK");
  }
  return Object.freeze({
    ...registry,
    DISPATCH_CHECK: dispatchCheck,
    CALL_HOLD: wrap(registry.CALL_HOLD, holdEnd),
    RECHECK: wrap(registry.RECHECK, recheckResult),
  });
}
