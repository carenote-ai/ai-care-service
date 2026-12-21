import type { CloseCheckReplyRequest, CloseCheckReplyResponse, DispatchCheckRequest, DispatchCheckResponse, Step } from "@ai-care/contracts";
import { appErrorOf, notFound, type DetectionConfig, type Logger, type SendOpsAlert } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import {
  findCloseCheckAlerted,
  isCloseCheckTarget,
  isDispatchCheckTarget,
  replyDispatchCheck,
  startCloseCheck,
  startDispatchCheck,
} from "@ai-care/shared/escalation";
import type { Outbox, OutboxContext } from "@ai-care/shared/queue";
import type { NotifyIncidentUpdated } from "@ai-care/shared/realtime";
import { and, desc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { assertRecipientAccess } from "../auth/assignment.js";
import * as actionRepo from "./actions.repository.js";
import type { ActionActor, ActionClosedEvent, ActionsService } from "./actions.service.js";
import * as repo from "./incidents.repository.js";

// 닫은 뒤 확인(F-INC-10)과 출동 뒤 도착 확인(F-INC-11)의 API 쪽 (이슈 #135).
// - 시작: 조치가 사건을 끝낸 트랜잭션(`ActionsDeps.afterClose`)에서 `createIncidentChecksAfterClose`가 다음 동작을 둡니다. 처리는 워커·주기 점검의 등록표입니다.
// - 답: `POST /incidents/{incidentId}/close-check-replies`, `POST /incidents/{incidentId}/dispatch-checks`.
//   역할은 라우터가(담당자만), 받는 사람인지는 이 서비스가 봅니다. 로그에는 ID·코드만 남깁니다.

const { incidentEvents, incidents } = schema;

export interface IncidentChecksAfterCloseDeps {
  config: Pick<DetectionConfig, "alert" | "incident">;
  logger: Logger;
  /** 닫은 뒤 확인의 관찰을 시작할 때 사건 모드를 다시 켭니다(`INCIDENT_MODE_START`, 명세 F-INC-07 1번). 커밋한 뒤 부르고 던지지 않습니다. */
  startIncidentMode?: (input: { incidentId: string; recipientId: string; traceId: string }) => Promise<void>;
}

/**
 * 조치가 사건을 끝낸 트랜잭션에서 부르는 `afterClose`. "화면만 보고" 오탐이면 닫은 뒤 확인을, "현장 출동"이면 출동 확인을 시작합니다.
 * 커밋한 뒤 할 일(사건 모드 다시 켜기)을 돌려줍니다.
 */
export function createIncidentChecksAfterClose(deps: IncidentChecksAfterCloseDeps): (ctx: OutboxContext, event: ActionClosedEvent) => Promise<(() => Promise<void>) | undefined> {
  const { config, logger } = deps;
  return async (ctx, event) => {
    if (isCloseCheckTarget(event)) {
      const started = await startCloseCheck(ctx, config.alert, { id: event.incidentId, traceId: event.traceId, currentStep: event.currentStep }, event.actedAt);
      if (!started) {
        return undefined;
      }
      logger.info("닫은 뒤 확인을 시작함", { traceId: event.traceId, incidentId: event.incidentId });
      return async () => {
        await deps.startIncidentMode?.({ incidentId: event.incidentId, recipientId: event.recipientId, traceId: event.traceId });
      };
    }
    if (isDispatchCheckTarget(event)) {
      const started = await startDispatchCheck(ctx, config, { id: event.incidentId }, event.actedAt);
      if (started) {
        logger.info("출동 확인을 시작함", { traceId: event.traceId, incidentId: event.incidentId });
      }
    }
    return undefined;
  };
}

export interface IncidentChecksDeps {
  db: NodePgDatabase<typeof schema>;
  outbox: Outbox;
  config: DetectionConfig;
  logger: Logger;
  sendOpsAlert: SendOpsAlert;
  /** "119 신고" 답은 조치 기록(`CALL_119`, F-INC-03의 오탐 뒤 119)으로 저장합니다. */
  actions: ActionsService;
  incidentUpdated?: NotifyIncidentUpdated;
  /** 도착 확인이 "도착함"으로 끝나 사건 모드 유지 조건이 사라졌을 수 있을 때 커밋 뒤 부릅니다(F-INC-07 1번). 던지지 않게 감쌉니다. 생략하면 부르지 않습니다. */
  stopIncidentModeIfDone?: (input: { incidentId: string; traceId: string }) => Promise<unknown>;
}

const stepOf = (value: number | null): Step | null => (value === 1 || value === 2 ? value : null);

export function createIncidentChecksService(deps: IncidentChecksDeps) {
  const { db, outbox, config, logger } = deps;

  /** 이 사건에 이미 남긴 닫은 뒤 확인의 답. 없으면 null. */
  async function previousCloseReply(reader: Pick<typeof db, "select">, incidentId: string): Promise<{ reply: string; at: Date } | null> {
    const rows = await reader
      .select({ detail: incidentEvents.detail, occurredAt: incidentEvents.occurredAt })
      .from(incidentEvents)
      .where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, "CLOSE_CHECK")))
      .orderBy(desc(incidentEvents.occurredAt));
    for (const row of rows) {
      const detail = (row.detail ?? {}) as Record<string, unknown>;
      if (detail.stage === "REPLIED" && typeof detail.reply === "string") {
        return { reply: detail.reply, at: row.occurredAt };
      }
    }
    return null;
  }

  return {
    /**
     * 닫은 뒤 확인의 답. 확인 알림을 받은 담당자만, 오탐으로 닫은 지 `incident.reopen_window_min` 안에만 받습니다.
     * - 404: 사건 없음, 또는 이 대상자에 배정되지 않음. 403 `INCIDENT_ACTION_NOT_ALLOWED`: 확인 알림을 받은 사람이 아님. 409 `INCIDENT_CHECK_NOT_PENDING`: 시간이 지났거나 다른 답을 이미 남김.
     * - 같은 답을 다시 보내면 처음 결과를 돌려줍니다("119 신고"는 같은 `clientRequestId`이면 조치도 한 건).
     */
    async replyCloseCheck(actor: ActionActor, incidentId: string, body: CloseCheckReplyRequest, traceId: string): Promise<CloseCheckReplyResponse> {
      const checked = await db.transaction(async (tx) => {
        const row = await repo.lockIncident(tx, incidentId);
        if (!row) {
          throw notFound();
        }
        const { incident } = row;
        // 배정되지 않은 대상자의 사건은 없는 사건과 같은 404입니다(부록 B 27번). 배정됐지만 확인 알림을 받은 사람이 아니면 아래 403입니다.
        await assertRecipientAccess(tx, actor, incident.recipientId);
        const alerted = await findCloseCheckAlerted(tx, incident.id);
        if (!alerted || alerted.userId !== actor.userId) {
          throw appErrorOf("INCIDENT_ACTION_NOT_ALLOWED", { status: incident.status });
        }
        const previous = await previousCloseReply(tx, incident.id);
        if (previous) {
          if (previous.reply !== body.reply) {
            throw appErrorOf("INCIDENT_CHECK_NOT_PENDING");
          }
          return { kind: "REPLAY" as const, status: incident.status, at: previous.at };
        }
        const now = await actionRepo.dbClock(tx);
        const closedAt = incident.closedAt;
        if (closedAt === null || now.getTime() > closedAt.getTime() + config.incident.reopen_window_min * 60_000) {
          throw appErrorOf("INCIDENT_CHECK_NOT_PENDING");
        }
        if (body.reply === "CONFIRM_FALSE") {
          if (incident.status !== "DISMISSED") {
            // 그 사이 다른 담당자가 "119 신고"로 바꿨습니다.
            throw appErrorOf("INCIDENT_ALREADY_CLOSED", { status: incident.status });
          }
          await tx.insert(incidentEvents).values({
            incidentId: incident.id,
            kind: "CLOSE_CHECK",
            detail: { stage: "REPLIED", reply: body.reply, repliedBy: actor.userId },
            occurredAt: now,
          });
          return { kind: "SAVED" as const, status: incident.status, at: now };
        }
        return { kind: "CALL_119" as const, status: incident.status, at: now };
      });

      if (checked.kind === "REPLAY") {
        if (body.reply === "CALL_119") {
          // 조치 기록이 같은 요청 ID로 처음 결과를 돌려주고, 끊겼던 119 접수를 이어 갑니다(#292).
          const replayed = await deps.actions.record(actor, incidentId, { clientRequestId: body.clientRequestId, actionType: "CALL_119" }, traceId);
          return { incidentId, status: replayed.status, reply: body.reply, repliedAt: checked.at.toISOString() };
        }
        return { incidentId, status: checked.status, reply: body.reply, repliedAt: checked.at.toISOString() };
      }
      if (checked.kind === "SAVED") {
        logger.info("닫은 뒤 확인의 답을 저장함", { traceId, incidentId, reply: body.reply });
        return { incidentId, status: checked.status, reply: body.reply, repliedAt: checked.at.toISOString() };
      }

      // "119 신고": 조치 기록이 사건을 `RESOLVED`로 바꾸고 모의 119를 접수합니다(F-INC-03 오탐 뒤 119). 받는 조건(열람 판단)도 조치 기록이 봅니다.
      const recorded = await deps.actions.record(actor, incidentId, { clientRequestId: body.clientRequestId, actionType: "CALL_119" }, traceId);
      const repliedAt = new Date(recorded.action.actedAt);
      await db.insert(incidentEvents).values({
        incidentId,
        kind: "CLOSE_CHECK",
        detail: { stage: "REPLIED", reply: body.reply, repliedBy: actor.userId, actionId: recorded.action.id },
        occurredAt: repliedAt,
      });
      logger.info("닫은 뒤 확인의 답으로 119 신고를 저장함", { traceId, incidentId });
      return { incidentId, status: recorded.status, reply: body.reply, repliedAt: repliedAt.toISOString() };
    },

    /**
     * 도착 확인의 답. "현장 출동"으로 사건을 끝낸 본인만 보냅니다.
     * - 404: 사건 없음, 또는 이 대상자에 배정되지 않음. 403 `INCIDENT_ACTION_NOT_ALLOWED`: 조치한 본인이 아님. 409 `INCIDENT_CHECK_NOT_PENDING`: 기다리는 질문이 없음.
     */
    async replyDispatchCheck(actor: ActionActor, incidentId: string, body: DispatchCheckRequest, traceId: string): Promise<DispatchCheckResponse> {
      const committed = await outbox.transaction(async (ctx) => {
        const [incident] = await ctx.tx.select().from(incidents).where(eq(incidents.id, incidentId)).limit(1).for("update");
        if (!incident) {
          throw notFound();
        }
        // 배정되지 않은 대상자의 사건은 없는 사건과 같은 404입니다(부록 B 27번). 배정됐지만 조치한 본인이 아니면 403입니다.
        await assertRecipientAccess(ctx.tx, actor, incident.recipientId);
        if (incident.closedBy !== actor.userId) {
          throw appErrorOf("INCIDENT_ACTION_NOT_ALLOWED", { status: incident.status });
        }
        const now = await actionRepo.dbClock(ctx.tx);
        const result = await replyDispatchCheck(ctx, { config, logger, sendOpsAlert: deps.sendOpsAlert }, incident, body.reply, now);
        if (result.kind === "NOT_PENDING") {
          throw appErrorOf("INCIDENT_CHECK_NOT_PENDING");
        }
        return { incident, now, result };
      });
      const { incident, now, result } = committed;
      logger.info("도착 확인의 답을 저장함", { traceId, incidentId, reply: body.reply });
      if (result.afterCommit) {
        try {
          await result.afterCommit();
        } catch (error) {
          logger.error("도착 확인의 답 뒤처리 실패", { traceId, incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
        }
      }
      if (body.reply === "ARRIVED") {
        try {
          await deps.stopIncidentModeIfDone?.({ incidentId, traceId });
        } catch (error) {
          logger.error("도착 확인 뒤 사건 모드 중지 확인 실패", { traceId, incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
        }
      }
      await deps.incidentUpdated?.({ incidentId, recipientId: incident.recipientId, status: incident.status, step: stepOf(incident.currentStep), isNew: false, updatedAt: now, traceId });
      return { incidentId, reply: body.reply, nextCheckAt: result.nextCheckAt?.toISOString() ?? null };
    },
  };
}

export type IncidentChecksService = ReturnType<typeof createIncidentChecksService>;
