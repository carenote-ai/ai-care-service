import { IncidentClosedPayload, idempotencyKey, type CloseMethod, type IncidentStatus, type QueueMessage } from "@ai-care/contracts";
import { and, eq, sql } from "drizzle-orm";
import { incidents, outboxMessages, recipients, users } from "../db/schema/index.js";
import { renderIncidentNotification } from "../incident/notification-templates.js";
import type { Logger } from "../logger.js";
import type { MessageHandler } from "../queue/consumer.js";
import { createEnvelope } from "../queue/envelope.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import { createOutboxContext, type DbExecutor, type OutboxContext, type OutboxDatabase } from "../queue/outbox.js";
import { findActiveRecipientDevices, publishDeviceCommand, stopIncidentModeIfDone } from "../realtime/incident-mode-stop.js";
import { findStreamRoomName } from "../realtime/live-room.js";
import type { ModeKeepConditions } from "../realtime/incident-mode.js";
import type { RedisLike } from "../realtime/redis.js";
import type { NotifyIncidentUpdated } from "../realtime/incident-updated.js";
import { findAlertAssignees, findLinkedGuardians } from "./first-step.js";

// 사건 종료 후처리 `INCIDENT_CLOSED` (명세 03 F-INC-07, 06장 4, 이슈 #134). 긴급 워커가 처리합니다.
// 사건을 끝낸 쪽(조치 #108, 늦은 기록의 재확인 #105, 새 사건으로 이어짐 #100)이 상태 변경과 같은 트랜잭션에 이 메시지를 넣습니다.
//
// ① `execute`(다시 해도 같은 결과인 일, 실패하면 메시지가 다시 보임)
//    - 영상: 영상을 보냈을 수 있는 사건(영상 방 행이 있거나, 방 행이 없어도 대상자가 영상에 동의함, #185)이면 대상자의 모든 기기에 `STREAM_STOP`을 바로 보냅니다(유지 조건과 상관없음, 부록 B 103번).
//    - 실시간 방 닫기·열람 권한 만료: 부를 자리만 둡니다(`closeLiveView`, #182가 채움).
//    - 사건 모드: 유지 판정 함수(#101)를 불러, 남은 유지 조건이 없을 때만 `INCIDENT_MODE_STOP`을 한 번 보냅니다. 남아 있으면 그 조건이 끝나는 쪽이 같은 함수를 부릅니다.
// ② `commit`(중복 방지 키와 같은 트랜잭션): 종료 알림 행과 사건 보고서 작업(`REPORT_GENERATE`)
// ③ `afterCommit`: 열린 화면에 `INCIDENT_UPDATED`
//
// DLQ에 들어와도 119로 전환하지 않습니다(`dlq.ts`의 그 밖 종류). 이름·수단 문구는 `notifications`에만 있고 로그·메시지에 싣지 않습니다.

export interface IncidentClosedDeps {
  db: OutboxDatabase;
  redis: Pick<RedisLike, "publish">;
  /** 사건 모드 유지 조건. API의 `GET /devices/{deviceId}/state`와 같은 것을 넘깁니다(`createDbModeConditions`). */
  conditions: ModeKeepConditions;
  notifyIncidentUpdated?: NotifyIncidentUpdated;
  /** 실시간 방 닫기와 열람 권한 만료(F-INC-07 2번). #182(`P1`)가 채울 자리입니다. 생략하면 아무것도 하지 않습니다. */
  closeLiveView?: (input: { incidentId: string; traceId: string }) => Promise<void>;
  logger: Logger;
}

type Skip = { kind: "SKIP"; reason: "BAD_PAYLOAD" | "NOT_FOUND" | "NOT_CLOSED" };
type Handled = { kind: "HANDLED"; incidentId: string; traceId: string };
export type IncidentClosedResult = Skip | Handled;

export type IncidentClosedCommitted =
  | Skip
  | {
      kind: "COMMITTED";
      incidentId: string;
      recipientId: string;
      status: IncidentStatus;
      step: 1 | 2 | null;
      at: Date;
      notified: number;
      isReportQueued: boolean;
    };

const CLOSED = new Set<IncidentStatus>(["RESOLVED", "DISMISSED"]);

export function createIncidentClosedHandler(deps: IncidentClosedDeps): MessageHandler<IncidentClosedResult, IncidentClosedCommitted> {
  const { db, redis, conditions, logger } = deps;

  return {
    async execute(message) {
      const payload = IncidentClosedPayload.safeParse(message.payload);
      if (!payload.success) {
        return { kind: "SKIP", reason: "BAD_PAYLOAD" };
      }
      const { incidentId } = payload.data;
      const fields = { traceId: message.traceId, incidentId };
      const [incident] = await db.select({ recipientId: incidents.recipientId, status: incidents.status }).from(incidents).where(eq(incidents.id, incidentId)).limit(1);
      if (!incident) {
        return { kind: "SKIP", reason: "NOT_FOUND" };
      }
      if (!CLOSED.has(incident.status)) {
        // 끝난 사건만 넣으므로 보통 없습니다(되돌린 상태는 없음). 있으면 아무것도 멈추지 않습니다.
        logger.warn("끝나지 않은 사건의 종료 후처리 메시지라 처리하지 않음", { ...fields, status: incident.status });
        return { kind: "SKIP", reason: "NOT_CLOSED" };
      }

      // 1. 영상은 조치 즉시 멈춥니다. 감지 기기는 아무도 열람하지 않아 방 행이 없을 때도 송출하므로(#185), 동의한 대상자면 사건의 방 이름으로 멈춥니다.
      const roomName = await findStreamRoomName(db, incidentId);
      if (roomName) {
        const targets = await findActiveRecipientDevices(db, incident.recipientId);
        await publishDeviceCommand(redis, targets.map((d) => d.id), { type: "STREAM_STOP", payload: { roomName } }, message.traceId);
      }
      // 2. 실시간 방 닫기·열람 권한 만료(#182)
      await deps.closeLiveView?.({ incidentId, traceId: message.traceId });
      // 1. 사건 모드는 유지 조건이 모두 끝났을 때만 멈춥니다(G-08).
      const mode = await stopIncidentModeIfDone({ db, redis, conditions }, { incidentId, traceId: message.traceId });
      logger.info("사건 종료: 영상·사건 모드 처리", { ...fields, isStreamStopped: roomName !== null, isModeStopped: mode.stopped, keepReasons: mode.decision?.reasons.join(",") ?? "" });
      return { kind: "HANDLED", incidentId, traceId: message.traceId };
    },

    async commit(tx, message, result) {
      if (result.kind === "SKIP") {
        return result;
      }
      const { incidentId } = result;
      const [incident] = await tx
        .select({
          recipientId: incidents.recipientId,
          type: incidents.type,
          status: incidents.status,
          currentStep: incidents.currentStep,
          closeMethod: incidents.closeMethod,
          closedBy: incidents.closedBy,
          recheckStartedAt: incidents.recheckStartedAt,
          escalatedAt: incidents.escalatedAt,
        })
        .from(incidents)
        .where(eq(incidents.id, incidentId))
        .limit(1)
        .for("update");
      if (!incident) {
        return { kind: "SKIP", reason: "NOT_FOUND" };
      }
      if (!CLOSED.has(incident.status)) {
        return { kind: "SKIP", reason: "NOT_CLOSED" };
      }
      const ctx = createOutboxContext(tx);
      const notified = await notifyClosed(ctx, { incidentId, traceId: message.traceId, ...incident });
      const isReportQueued = await enqueueIncidentReportOnce(ctx, { incidentId, traceId: message.traceId, ...incident });
      const [clock] = (await tx.execute<{ now: Date | string }>(sql`SELECT now() AS now`)).rows;
      return {
        kind: "COMMITTED",
        incidentId,
        recipientId: incident.recipientId,
        status: incident.status,
        step: incident.currentStep === 1 || incident.currentStep === 2 ? incident.currentStep : null,
        at: new Date(clock!.now),
        notified,
        isReportQueued,
      };
    },

    async afterCommit(message: QueueMessage, committed) {
      if (committed.kind !== "COMMITTED") {
        return;
      }
      logger.info("사건 종료 후처리 완료", { traceId: message.traceId, incidentId: committed.incidentId, notified: committed.notified, isReportQueued: committed.isReportQueued });
      // 3. 열린 화면. 끝낸 쪽도 커밋 뒤에 보내지만, 종료 후처리가 끝난 뒤(알림 행이 생긴 뒤)의 상태를 한 번 더 알립니다.
      await deps.notifyIncidentUpdated?.({
        incidentId: committed.incidentId,
        recipientId: committed.recipientId,
        status: committed.status,
        step: committed.step,
        isNew: false,
        updatedAt: committed.at,
        traceId: message.traceId,
      });
    },
  };
}

interface ClosedIncident {
  incidentId: string;
  traceId: string;
  recipientId: string;
  type: string;
  status: IncidentStatus;
  closeMethod: CloseMethod | null;
  closedBy: string | null;
  recheckStartedAt: Date | null;
  escalatedAt: Date | null;
}

/**
 * 4. 조치하지 않은 쪽 담당자(1·2차 가운데 끝낸 사람이 아닌 쪽)와, 보호자 공유 알림을 켠 대상자의 보호자에게 `INCIDENT_CLOSED`(일반 채널).
 * 끝낸 사람이 없는 자동 종료(늦은 기록 재확인의 "앉거나 서 있음", 새 사건으로 이어짐)는 "끝낸 사람"을 알릴 수 없어 보내지 않습니다.
 * 새 사건으로 이어진 경우는 새 사건의 알림이 가고, 자동 종료는 열린 화면의 `INCIDENT_UPDATED`로 보입니다.
 */
async function notifyClosed(ctx: OutboxContext, incident: ClosedIncident): Promise<number> {
  if (incident.closedBy === null || incident.closeMethod === null) {
    return 0;
  }
  const { tx } = ctx;
  const [recipient] = await tx
    .select({ name: recipients.name, isGuardianAlertEnabled: recipients.isGuardianAlertEnabled })
    .from(recipients)
    .where(eq(recipients.id, incident.recipientId))
    .limit(1);
  const [closer] = await tx.select({ name: users.name }).from(users).where(eq(users.id, incident.closedBy)).limit(1);
  if (!recipient || !closer) {
    return 0;
  }
  const assignees = await findAlertAssignees(tx, incident.recipientId);
  const staff = [assignees.first, assignees.second].filter((id): id is string => id !== null && id !== incident.closedBy);
  const guardianIds = recipient.isGuardianAlertEnabled ? await findLinkedGuardians(tx, incident.recipientId) : [];
  const content = renderIncidentNotification("INCIDENT_CLOSED", { recipientName: recipient.name, closerName: closer.name, closeMethod: incident.closeMethod });
  const userIds = [...new Set([...staff, ...guardianIds])];
  for (const userId of userIds) {
    await requestGeneralNotification(ctx, {
      userId,
      type: "INCIDENT_CLOSED",
      reference: { kind: "incident", id: incident.incidentId },
      traceId: incident.traceId,
      content,
    });
  }
  return userIds.length;
}

/**
 * 사건 보고서를 만들 사건인지(F-INC-07 5번, F-RPT-03).
 * - `RESOLVED`로 끝난 낙상·도움 요청 사건. 복구 뒤 이어 간 사건도 같은 사건이라 포함됩니다.
 * - 누움 확인(`LYING_LONG`)은 낙상 절차(재확인·119)로 넘어간 사건만: 재확인을 시작했거나 119로 넘어간 기록이 있을 때입니다.
 * - "새 사건으로 이어짐"(`NEW_INCIDENT`)은 따로 만들지 않습니다(새 사건의 기록에 앞 사건으로 연결, `previous_incident_id`).
 * - `DISMISSED`는 만들지 않고 일일 리포트에 건수만 들어갑니다.
 */
export function needsIncidentReport(incident: Pick<ClosedIncident, "type" | "status" | "closeMethod" | "recheckStartedAt" | "escalatedAt">): boolean {
  if (incident.status !== "RESOLVED" || incident.closeMethod === "NEW_INCIDENT") {
    return false;
  }
  if (incident.type === "FALL" || incident.type === "HELP_REQUEST") {
    return true;
  }
  return incident.type === "LYING_LONG" && (incident.recheckStartedAt !== null || incident.escalatedAt !== null);
}

/**
 * 5. 사건 보고서 작업(`REPORT_GENERATE`, 판 1)을 보고서 큐에 한 번만 넣습니다. 넣었으면 true.
 * 부르는 쪽이 사건 행을 잠근 트랜잭션에서 부릅니다. 같은 사건의 작업이 아웃박스에 이미 있으면 넣지 않습니다:
 * 같은 `INCIDENT_CLOSED`는 중복 방지 키가 막지만, 오탐으로 끝낸 뒤 10분 안의 119 신고(`DISMISSED` → `RESOLVED`)는 조치 API가 이 함수를 따로 부르기 때문입니다.
 */
export async function enqueueIncidentReportOnce(ctx: OutboxContext, incident: Pick<ClosedIncident, "incidentId" | "traceId" | "type" | "status" | "closeMethod" | "recheckStartedAt" | "escalatedAt">): Promise<boolean> {
  if (!needsIncidentReport(incident)) {
    return false;
  }
  const key = idempotencyKey.reportGenerateIncident(incident.incidentId, 1);
  if (await hasOutboxMessage(ctx.tx, key)) {
    return false;
  }
  await ctx.enqueue({
    queue: "REPORT",
    message: createEnvelope({
      type: "REPORT_GENERATE",
      idempotencyKey: key,
      traceId: incident.traceId,
      incidentId: incident.incidentId,
      payload: { reportType: "INCIDENT", incidentId: incident.incidentId, revision: 1 },
    }),
  });
  return true;
}

async function hasOutboxMessage(tx: DbExecutor, key: string): Promise<boolean> {
  const rows = await tx
    .select({ id: outboxMessages.id })
    .from(outboxMessages)
    .where(and(eq(outboxMessages.messageType, "REPORT_GENERATE"), sql`${outboxMessages.envelope}->>'idempotencyKey' = ${key}`))
    .limit(1);
  return rows.length > 0;
}
