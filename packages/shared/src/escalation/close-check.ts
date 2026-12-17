import type { CloseMethod, Step } from "@ai-care/contracts";
import { and, desc, eq } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";
import { incidentEvents, incidents, recipients } from "../db/schema/index.js";
import { recordIncidentEvent } from "../incident/incident-events.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { INCIDENT_NOTIFICATION_TYPES, renderIncidentNotification } from "../incident/notification-templates.js";
import type { Logger } from "../logger.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import type { DbExecutor, OutboxContext } from "../queue/outbox.js";
import type { RedisLike } from "../realtime/redis.js";
import { readRecheckCameras } from "../realtime/skeleton-store.js";
import { findAlertAssignees } from "./first-step.js";
import type { EscalationPhaseRegistry, IncidentRow, PhaseHandlerResult } from "./phase-registry.js";
import { enqueueEscalationTimer, secondsAfter } from "./timers.js";

// 오탐으로 닫은 뒤 확인 (명세 03 F-INC-10, 이슈 #135 할 일 1~3).
// - 시작(`startCloseCheck`): 조치가 사건을 `DISMISSED`로 닫은 같은 트랜잭션에서, 종료 수단이 "화면만 보고"(`SCREEN_ONLY`)이면 부릅니다.
//   대상자 본인의 "아니오"(F-INC-12)로 닫은 사건은 그 경로(#170)가 같은 함수를 부릅니다. 전화·방문으로 닫은 사건은 부르지 않습니다.
//   다음 동작 `CLOSE_CHECK`, 마감 지금 + `alert.recheck_sec`(명세: 재확인과 같은 30초)을 저장하고 타이머를 같은 트랜잭션에 넣습니다.
//   사건 모드는 이 동안 유지합니다(유지 조건 `CLOSE_CHECK`). 꺼져 있으면 부르는 쪽이 커밋한 뒤 `INCIDENT_MODE_START`를 다시 보냅니다.
// - 마감(`CLOSE_CHECK` 처리기): 닫은 뒤 들어온 좌표 가운데 마지막 자세가 앉음·섬인 카메라가 하나라도 있으면 알리지 않습니다.
//   그 밖(누움, 가림, 좌표 없음)이면 닫은 사람이 아닌 담당자에게 긴급 `INCIDENT_CLOSE_CHECK`(1차가 닫았으면 2차, 2차가 닫았으면 1차, 본인이 닫았으면 1차),
//   닫은 사람(담당자)에게 일반 `INCIDENT_CLOSE_CHECK`를 한 번 보냅니다. 받은 사람의 답은 `POST /incidents/{incidentId}/close-check-replies`입니다(API).
// - 아무도 답하지 않아도 자동 119는 없습니다(F-INC-10 5번). 다음 동작은 마감에서 비웁니다.
// - 그 사이 다른 담당자가 "119 신고"로 사건을 `RESOLVED`로 바꿨으면(F-INC-03 오탐 뒤 119) 알리지 않고 다음 동작만 비웁니다.
//
// 알림의 `step`은 비웁니다(`null`). 체인 단계 알림이 아니라 끝난 사건에도 보내야 하므로 체인 단계 확인(`createChainStepGuard`)에 막히지 않게 합니다.
// 사건 이력은 `CLOSE_CHECK` 한 종류에 `detail.stage`로 단계를 남깁니다: `STARTED` → `UPRIGHT`|`ALERTED`|`SKIPPED` → (`REPLIED`).

/** 닫은 뒤 확인에서 쓰는 설정 */
export type CloseCheckConfig = Pick<DetectionConfig["alert"], "recheck_sec">;

/** 사건 이력 `CLOSE_CHECK`의 단계 */
export type CloseCheckStage = "STARTED" | "UPRIGHT" | "ALERTED" | "SKIPPED" | "REPLIED";

/** 닫은 뒤 확인을 하는 종료 수단. 본인 "아니오"(#170)는 그 경로가 직접 `startCloseCheck`를 부릅니다. */
const CLOSE_CHECK_METHODS: readonly CloseMethod[] = ["SCREEN_ONLY"];

/** 조치로 닫힌 사건이 닫은 뒤 확인의 대상인지(F-INC-10 1번). 오탐(`DISMISSED`)이고 "화면만 보고"로 닫았을 때만. */
export function isCloseCheckTarget(input: { toStatus: string; closeMethod: string }): boolean {
  return input.toStatus === "DISMISSED" && (CLOSE_CHECK_METHODS as readonly string[]).includes(input.closeMethod);
}

/**
 * 닫은 뒤 확인을 시작합니다. 사건을 `DISMISSED`로 닫은 트랜잭션 안에서 부릅니다.
 * 사건이 `DISMISSED`일 때만 다음 동작을 `CLOSE_CHECK`로 두고 타이머를 넣습니다. 바뀐 행이 없으면 null입니다.
 */
export async function startCloseCheck(
  ctx: OutboxContext,
  alert: CloseCheckConfig,
  incident: Pick<IncidentRow, "id" | "traceId" | "currentStep">,
  now: Date,
): Promise<{ dueAt: Date } | null> {
  const dueAt = secondsAfter(now, alert.recheck_sec);
  const changed = await ctx.tx
    .update(incidents)
    .set({ timerPhase: "CLOSE_CHECK", timerDueAt: dueAt })
    .where(and(eq(incidents.id, incident.id), eq(incidents.status, "DISMISSED")))
    .returning({ id: incidents.id });
  if (changed.length === 0) {
    return null;
  }
  await recordIncidentEvent(ctx.tx, { incidentId: incident.id, kind: "CLOSE_CHECK", detail: { stage: "STARTED" satisfies CloseCheckStage, dueAt: dueAt.toISOString() }, occurredAt: now });
  const step: Step = incident.currentStep === 2 ? 2 : 1;
  await enqueueEscalationTimer(ctx, { incidentId: incident.id, traceId: incident.traceId, step, phase: "CLOSE_CHECK", dueAt, delaySec: alert.recheck_sec });
  return { dueAt };
}

/** 닫은 뒤 확인의 자세 판정. Redis의 판정 자료(#101)를 읽습니다. */
export interface CloseCheckWatch {
  /** `sinceMs` 뒤에 들어온 좌표 가운데 마지막 자세가 앉음·섬인 카메라가 하나라도 있으면 참. 시각은 서버가 받은 시각입니다. */
  isUprightSince(incidentId: string, sinceMs: number): Promise<boolean>;
}

const UPRIGHT = new Set<string>(["STANDING", "SITTING", "SIT_OR_STAND"]);

export function createCloseCheckWatch(redis: RedisLike): CloseCheckWatch {
  return {
    async isUprightSince(incidentId, sinceMs) {
      const { cameras } = await readRecheckCameras(redis, incidentId);
      return cameras.some((c) => c.lastFrameAtMs >= sinceMs && c.lastPosture !== null && UPRIGHT.has(c.lastPosture));
    },
  };
}

/** 닫은 뒤 확인 알림을 받을 담당자. 1차가 닫았으면 2차, 2차가 닫았으면 1차, 그 밖(본인·담당자 아님)이면 1차입니다(F-INC-10 3번). */
export function closeCheckTargetOf(assignees: { first: string | null; second: string | null }, closedBy: string | null): string | null {
  if (closedBy !== null && closedBy === assignees.first) {
    return assignees.second;
  }
  if (closedBy !== null && closedBy === assignees.second) {
    return assignees.first;
  }
  return assignees.first;
}

/** 이 사건의 닫은 뒤 확인 알림을 받은 담당자. 알림을 보내지 않았으면 null입니다. */
export async function findCloseCheckAlerted(db: Pick<DbExecutor, "select">, incidentId: string): Promise<{ userId: string; alertedAt: Date } | null> {
  const rows = await db
    .select({ detail: incidentEvents.detail, occurredAt: incidentEvents.occurredAt })
    .from(incidentEvents)
    .where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, "CLOSE_CHECK")))
    .orderBy(desc(incidentEvents.occurredAt));
  for (const row of rows) {
    const detail = (row.detail ?? {}) as Record<string, unknown>;
    if (detail.stage === "ALERTED" && typeof detail.notifiedUserId === "string") {
      return { userId: detail.notifiedUserId, alertedAt: row.occurredAt };
    }
  }
  return null;
}

/** 알림 문구의 대상자 성명. 문구(`notifications.title`)에만 쓰고 로그·푸시에는 싣지 않습니다. */
export async function recipientNameOf(db: Pick<DbExecutor, "select">, recipientId: string): Promise<string> {
  const [row] = await db.select({ name: recipients.name }).from(recipients).where(eq(recipients.id, recipientId)).limit(1);
  return row?.name ?? "";
}

export interface CloseCheckHandlerDeps {
  alert: CloseCheckConfig;
  watch: CloseCheckWatch;
  logger: Logger;
}

/** #103 등록표에 `CLOSE_CHECK`를 등록합니다. */
export function createCloseCheckHandlers(deps: CloseCheckHandlerDeps): EscalationPhaseRegistry {
  const { alert, watch, logger } = deps;

  /** 다음 동작을 비웁니다. 지금 다음 동작이 `CLOSE_CHECK`일 때만. */
  async function clearPhase(ctx: OutboxContext, incident: IncidentRow): Promise<boolean> {
    const changed = await ctx.tx
      .update(incidents)
      .set({ timerPhase: null, timerDueAt: null })
      .where(and(eq(incidents.id, incident.id), eq(incidents.timerPhase, "CLOSE_CHECK")))
      .returning({ id: incidents.id });
    return changed.length > 0;
  }

  const changeOf = (incident: IncidentRow, now: Date) => ({
    incidentId: incident.id,
    recipientId: incident.recipientId,
    status: incident.status,
    step: (incident.currentStep as Step | null) ?? null,
    updatedAt: now,
    traceId: incident.traceId,
  });

  return {
    async CLOSE_CHECK({ ctx, incident, now }): Promise<PhaseHandlerResult> {
      const fields = { traceId: incident.traceId, incidentId: incident.id };
      if (incident.status !== "DISMISSED") {
        // 그 사이 "119 신고"로 `RESOLVED`가 됐습니다. 알리지 않고 다음 동작만 비웁니다.
        if (!(await clearPhase(ctx, incident))) {
          return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
        }
        await recordIncidentEvent(ctx.tx, { incidentId: incident.id, kind: "CLOSE_CHECK", detail: { stage: "SKIPPED" satisfies CloseCheckStage, reason: "NOT_DISMISSED", status: incident.status }, occurredAt: now });
        logger.info("닫은 뒤 확인: 사건이 오탐 종료가 아니어서 알리지 않음", { ...fields, status: incident.status });
        return { kind: "ADVANCED", change: changeOf(incident, now) };
      }
      // 관찰 시작은 마감에서 `alert.recheck_sec`을 뺀 때입니다(닫은 시각과 같음). 닫은 시각이 있으면 그것을 씁니다.
      const since = incident.closedAt ?? secondsAfter(incident.timerDueAt ?? now, -alert.recheck_sec);
      let isUpright = false;
      try {
        isUpright = await watch.isUprightSince(incident.id, since.getTime());
      } catch (error) {
        // 판정 자료를 읽지 못하면 앉거나 선 것을 확인하지 못한 것이므로 알립니다(좌표 없음과 같음).
        logger.warn("닫은 뒤 확인: 판정 자료를 읽지 못해 확인 알림을 보냄", { ...fields, reason: error instanceof Error ? error.name : "UNKNOWN" });
      }
      if (!(await clearPhase(ctx, incident))) {
        return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
      }
      if (isUpright) {
        await recordIncidentEvent(ctx.tx, { incidentId: incident.id, kind: "CLOSE_CHECK", detail: { stage: "UPRIGHT" satisfies CloseCheckStage }, occurredAt: now });
        logger.info("닫은 뒤 확인: 앉거나 선 좌표가 들어와 알리지 않음", fields);
        return { kind: "ADVANCED", change: changeOf(incident, now) };
      }

      const assignees = await findAlertAssignees(ctx.tx, incident.recipientId);
      const target = closeCheckTargetOf(assignees, incident.closedBy);
      if (target === null) {
        await recordIncidentEvent(ctx.tx, { incidentId: incident.id, kind: "CLOSE_CHECK", detail: { stage: "SKIPPED" satisfies CloseCheckStage, reason: "NO_TARGET" }, occurredAt: now });
        logger.warn("닫은 뒤 확인: 알림을 받을 담당자가 배정돼 있지 않음", fields);
        return { kind: "ADVANCED", change: changeOf(incident, now) };
      }
      const text = renderIncidentNotification("CLOSE_CHECK", { recipientName: await recipientNameOf(ctx.tx, incident.recipientId) });
      const { notificationId } = await requestIncidentNotification(ctx, {
        incidentId: incident.id,
        userId: target,
        type: INCIDENT_NOTIFICATION_TYPES.CLOSE_CHECK,
        step: null,
        target: "ASSIGNEE",
        ...text,
        traceId: incident.traceId,
      });
      // 닫은 사람이 담당자면 일반 알림을 한 번 보냅니다. 본인이 닫은 사건(담당자 아님)은 보내지 않습니다.
      const closer = incident.closedBy !== null && (incident.closedBy === assignees.first || incident.closedBy === assignees.second) ? incident.closedBy : null;
      let closerNotificationId: string | null = null;
      if (closer !== null && closer !== target) {
        const sent = await requestGeneralNotification(ctx, { userId: closer, type: "INCIDENT_CLOSE_CHECK", reference: { kind: "incident", id: incident.id }, traceId: incident.traceId });
        closerNotificationId = sent.notificationId;
      }
      await recordIncidentEvent(ctx.tx, {
        incidentId: incident.id,
        kind: "CLOSE_CHECK",
        detail: { stage: "ALERTED" satisfies CloseCheckStage, notifiedUserId: target, notificationId, closerNotificationId },
        occurredAt: now,
      });
      logger.info("닫은 뒤 확인: 앉거나 선 좌표가 없어 다른 담당자에게 확인을 요청함", { ...fields, hasCloserNotice: closerNotificationId !== null });
      return { kind: "ADVANCED", change: changeOf(incident, now) };
    },
  };
}
