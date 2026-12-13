import type { QueueMessage, Step } from "@ai-care/contracts";
import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";
import { incidentEvents, incidents, notifications, processedMessages } from "../db/schema/index.js";
import type { EmergencyCallRequest, EmergencyCallResult } from "../emergency-call/report.js";
import type { Logger } from "../logger.js";
import { markNotificationFailed } from "../notification/push-send-handler.js";
import type { OpsAlertKind } from "../ops-alert/catalog.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import { parseQueueMessage } from "../queue/consumer.js";
import type { DbExecutor, Outbox, OutboxContext } from "../queue/outbox.js";
import type { ReceivedMessage, SqsGateway } from "../queue/sqs.js";
import { recordIncidentEvent } from "../incident/incident-events.js";
import { CALL_HOLD_UNREACHED_REASON } from "./call-gate.js";
import {
  callHoldsOf,
  failedAlertsSinceHoldOf,
  holdEndedAtOf,
  isLateHoldAlertsUnreached,
  NOT_ELIGIBLE_ALERT_NOTIFICATIONS_KEY,
  type CallHoldRecord,
} from "./call-hold-unreached.js";
import { escalateToSecond } from "./step-timeout.js";
import { dbNow, enqueueEscalationTimer, secondsAfter } from "./timers.js";

// DLQ 처리기 (명세 03 F-ESC-04 DLQ 처리 표, 인프라 3.8·3.17, 이슈 #106).
// 긴급 DLQ에 들어온 메시지를 종류와 단계로 나눠 처리하고, 처리마다 Discord(운영 알림)로 한 번 알립니다.
//
// | 메시지                                   | 처리                                                                 |
// |------------------------------------------|----------------------------------------------------------------------|
// | 1차 담당자 `PUSH_SEND`(`step` 1)         | 2차로 넘김(`escalateToSecond`). 2차 알림·타이머는 같은 트랜잭션의 아웃박스로 긴급 큐에 바로 넣음 |
// | 2차 담당자 `PUSH_SEND`(`step` 2)         | 119(모의) 접수 공통 함수(사유 `PUSH_FAILED`). 점수 불일치·상한은 접수 함수의 게이트가 보류 |
// | 119 보류 알림(`step` 2). 보류 중이든 끝난 뒤든 | 119로 넘기지 않음. 119로 갈지는 보류 뒤의 재확인이 정함. 사건 이력 `CALL_HOLD`의 알림 행 ID로 가림(부록 B 305번) |
// |   예외: 보류 끝 재확인이 조건 미달로 끝난 뒤 보류 알림과 "[위험 지속]" 알림(보류 전 포함)이 모두 실패 | 119 접수 공통 함수(사유 `PUSH_FAILED`, 부록 B 311번, #566) |
// | 보류를 거친 사건에서 보류 끝(보류 끝 재확인 시작) 전에 만든 일반 2차 알림. 보류가 끝난 뒤 처리 | 119로 넘기지 않음. 보류 끝의 재확인이 정함. 알림을 만든 시각과 보류 끝 이력의 시각으로 가림(부록 B 309번, #566) |
// | 사건이 119 보류(`CALL_HOLD`)일 때 온 그 밖의 `step` 2 담당자 발송 | 119로 넘기지 않음. 보류가 끝나면 `CALL_HOLD` 처리기의 재확인이 이어 감(부록 B 300번) |
// | 보류 중 보낸 알림(보류 알림 + "[위험 지속]" 알림) 전원 실패 | 119로 넘기지 않고 보류 마감을 `alert.call_hold_unreached_wait_sec` 뒤로 앞당김(부록 B 306번) |
// | "[위험 지속] 확인 필요" 알림(`step` 2)   | 같은 사건의 이 알림 대상자 전원이 실패했을 때만 119. 누가 받았으면 넘기지 않음. 보류 중이면 위 두 줄을 따름 |
// | 만든 지 `alert.stale_message_min` 넘은 단계 발송 | 넘기지 않음(`STALE_HELD`). 사건은 주기 점검의 늦어진 사건 규칙(#107)이 이어 감 |
// | 보호자·일반 알림의 `PUSH_SEND`           | 알림만 `FAILED`. 체인에 영향 없음                                    |
// | `ESCALATION_TIMER`                       | 긴급 큐에 한 번 다시 넣음. 다시 DLQ로 오면 알리고 주기 점검에 맡김     |
// | 그 밖(`INCIDENT_CLOSED`, `LIVE_ROOM_CLOSE`, `LINK_EXPIRE` 등) | 119 없음, 알림만                                    |
//
// 단계 발송은 `step`이 있고 `target`이 `ASSIGNEE`인 `PUSH_SEND`뿐입니다(F-ESC-04 8번). 그 밖의 발송 실패는 119로 가지 않습니다.
//
// DLQ 처리기 2대가 같은 메시지를 받아도 한 번만 처리하고 알리도록, 처리한 메시지는 `processed_messages`에 `DLQ:{messageId}` 키로 남깁니다.
// 키를 먼저 남긴 쪽만 알립니다. 상태를 바꾸는 일(2차 전이, 119 접수)은 모두 조건부 업데이트라 겹쳐 불러도 한 번만 바뀝니다.
// 119 접수는 접수 공통 함수가 자기 트랜잭션을 여므로, 접수를 먼저 부르고 끝난 뒤에 키를 남깁니다. 그 사이 멈추면 키가 없어 다시 처리하고,
// 접수 함수는 이미 접수한 사건이면 아무것도 하지 않습니다.
//
// DB를 쓸 수 없으면(연결 실패 등) 아무것도 바꾸지 않고 메시지를 DLQ에 남긴 채 알립니다. DLQ 가시성(5분) 뒤 다시 보이고,
// 그 사이 DB가 돌아오면 주기 점검(#107)이 마감 시각으로 사건을 이어 갑니다(F-ESC-04 12/1 항목).

/** DLQ 처리 결과의 사유 코드. 운영 알림의 사유와 로그에 씁니다. */
export type DlqHandledReason =
  /** 1차 발송 실패로 2차로 넘김 */
  | "ADVANCED_TO_SECOND"
  /** 2차 발송 실패로 119 접수 공통 함수를 불러 사건이 119로 넘어감(접수 실패 뒤 재시도 대기 포함) */
  | "ESCALATED_119"
  /**
   * 119 보류라 119로 넘기지 않음. 2차 발송 실패를 접수 함수의 1단계(점수 불일치·하루 상한)가 보류로 돌렸거나(보류 알림은 게이트가 따로 보냄),
   * 이미 보류 중인 사건의 `step` 2 발송이 실패함(부록 B 300번)
   */
  | "CALL_HELD"
  /** 사건이 이미 다음 단계로 갔거나 끝나 넘기지 않음 */
  | "ALREADY_ADVANCED"
  /** 만든 지 `alert.stale_message_min` 넘은 단계 발송이라 넘기지 않음 */
  | "STALE_HELD"
  /** "[위험 지속]" 알림을 다른 대상자가 받아 119로 넘기지 않음 */
  | "OTHER_RECIPIENT_RECEIVED"
  /** "[위험 지속]" 알림의 다른 대상자 발송이 아직 끝나지 않아 판단을 그 메시지에 맡김 */
  | "WAITING_OTHER_RECIPIENTS"
  /** 체인에 영향이 없는 메시지(보호자·일반 알림, 영상 방 닫기 등) */
  | "NO_CHAIN_EFFECT"
  /** 타이머를 긴급 큐에 한 번 다시 넣음 */
  | "TIMER_REQUEUED"
  /** 다시 넣은 타이머가 또 DLQ로 옴. 주기 점검에 맡김 */
  | "TIMER_RETRY_FAILED"
  /** 모르는 종류·버전·형식 */
  | "UNKNOWN_MESSAGE";

export type DlqOutcome =
  | { kind: "HANDLED"; reason: DlqHandledReason }
  /** 다른 DLQ 처리기가 먼저 처리함. 알리지 않고 지움 */
  | { kind: "DUPLICATE" }
  /** 처리하지 못해 DLQ에 남김(DB 장애 등). 알리고 지우지 않음 */
  | { kind: "KEPT" };

export interface DlqProcessorDeps {
  db: { transaction<T>(work: (tx: DbExecutor) => Promise<T>): Promise<T> } & Pick<DbExecutor, "select">;
  outbox: Outbox;
  /** DLQ에서 지우고, 타이머를 긴급 큐에 다시 넣습니다. */
  sqs: Pick<SqsGateway, "delete" | "send">;
  alert: Pick<DetectionConfig["alert"], "read_timeout_sec" | "stale_message_min" | "call_hold_unreached_wait_sec">;
  logger: Logger;
  sendOpsAlert: SendOpsAlert;
  /** 119(모의) 접수 공통 함수(#104 `EmergencyCall.report`). 꺼져 있으면 단계 2 발송 실패를 처리하지 못해 DLQ에 남깁니다. */
  report119: ((outbox: Outbox, request: EmergencyCallRequest) => Promise<EmergencyCallResult>) | null;
}

/** 이 DLQ 메시지를 처리했다는 중복 방지 키. 원래 메시지의 키와 겹치지 않게 앞에 `DLQ:`를 붙입니다. */
export const dlqProcessedKey = (messageId: string): string => `DLQ:${messageId}`;

class Report119UnavailableError extends Error {
  constructor() {
    super("119 접수 함수가 켜져 있지 않음");
    this.name = "Report119UnavailableError";
  }
}

const RECEIVED_STATUSES = ["SENT", "DELIVERED", "READ", "ACTED"] as const;

/** 체인 단계 발송인가(F-ESC-04 8번): `step`이 있고 받는 사람이 담당자. */
function chainStepOf(message: QueueMessage): Step | null {
  if (message.type !== "PUSH_SEND" || message.payload.target !== "ASSIGNEE") {
    return null;
  }
  return message.payload.step ?? null;
}

/** 처리 키를 남깁니다. 이미 있으면(다른 처리기가 먼저 남김) `false`. */
async function claimKey(tx: DbExecutor, message: QueueMessage): Promise<boolean> {
  const [row] = await tx
    .insert(processedMessages)
    .values({ idempotencyKey: dlqProcessedKey(message.messageId), messageType: message.type })
    .onConflictDoNothing({ target: processedMessages.idempotencyKey })
    .returning({ id: processedMessages.id });
  return row !== undefined;
}

async function isClaimed(db: Pick<DbExecutor, "select">, message: QueueMessage): Promise<boolean> {
  const rows = await db
    .select({ id: processedMessages.id })
    .from(processedMessages)
    .where(eq(processedMessages.idempotencyKey, dlqProcessedKey(message.messageId)))
    .limit(1);
  return rows.length > 0;
}

/** 워커가 이미 `FAILED`로 기록한 알림에 DLQ 처리 결과만 남깁니다(결과가 비어 있을 때만). */
async function recordDlqResult(tx: DbExecutor, notificationId: string, dlqResult: "ADVANCED" | "ALREADY_ADVANCED" | "STALE_HELD"): Promise<void> {
  // 워커가 기록하지 못한 채 온 알림은 여기서 `FAILED`로 바꿉니다(F-ESC-04 3번). 사유는 워커가 남긴 마지막 사유를 그대로 둡니다.
  const changed = await markNotificationFailed(tx, { notificationId, reason: null, dlqResult });
  if (!changed) {
    await tx
      .update(notifications)
      .set({ dlqResult })
      .where(and(eq(notifications.id, notificationId), isNull(notifications.dlqResult)));
  }
}

/** 만든 지 `alert.stale_message_min`을 넘은 메시지인가. DB 시각으로 잽니다. */
function isStale(message: QueueMessage, now: Date, alert: Pick<DetectionConfig["alert"], "stale_message_min">): boolean {
  return now.getTime() - new Date(message.createdAt).getTime() > alert.stale_message_min * 60 * 1000;
}

/** "[위험 지속] 확인 필요" 동시 알림이면 같은 사건의 그 알림 행 ID 목록을, 아니면 `null`을 돌려줍니다. */
async function notEligibleAlertGroupOf(tx: DbExecutor, incidentId: string, notificationId: string): Promise<string[] | null> {
  const rows = await tx
    .select({ detail: incidentEvents.detail })
    .from(incidentEvents)
    .where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, "RECHECK")));
  for (const row of rows) {
    const ids = (row.detail as Record<string, unknown> | null)?.[NOT_ELIGIBLE_ALERT_NOTIFICATIONS_KEY];
    if (Array.isArray(ids) && ids.includes(notificationId)) {
      return ids.filter((id): id is string => typeof id === "string");
    }
  }
  return null;
}

/**
 * 119 보류 중 담당자 전원에게 닿지 않았으면 보류 마감을 `alert.call_hold_unreached_wait_sec` 뒤로 앞당깁니다(F-ESC-03, 부록 B 306번).
 * 판정: 보류에 들어간 뒤 보낸 알림이 모두 `FAILED`(`failedAlertsSinceHoldOf`, 재확인 처리기의 부록 B 307번과 같은 판정). 아직 발송 중인 알림이 있으면 그 알림의 마지막 실패가 판정합니다(사건 행을 잠가 차례로 봄).
 * 마감은 조건부 업데이트로 앞당깁니다. 원래 마감이 더 이르거나, 이미 앞당겼으면(뒤늦게 온 실패) 바꾸지 않습니다.
 * 앞당긴 마감의 `CALL_HOLD` 타이머를 같은 트랜잭션에 넣습니다. 원래 5분 타이머는 마감이 달라 지난 타이머로 버려집니다.
 */
async function advanceHoldIfUnreached(
  ctx: OutboxContext,
  deps: Pick<DlqProcessorDeps, "alert" | "logger">,
  input: { incident: typeof incidents.$inferSelect; notificationId: string; holds: CallHoldRecord[]; now: Date },
): Promise<boolean> {
  const { tx } = ctx;
  const { incident, now } = input;
  const sent = await failedAlertsSinceHoldOf(tx, incident.id, input.holds);
  if (sent === null || !sent.includes(input.notificationId)) {
    return false;
  }
  const waitSec = deps.alert.call_hold_unreached_wait_sec;
  const dueAt = secondsAfter(now, waitSec);
  const changed = await tx
    .update(incidents)
    .set({ timerDueAt: dueAt })
    .where(and(eq(incidents.id, incident.id), eq(incidents.status, "NOTIFYING_2ND"), eq(incidents.timerPhase, "CALL_HOLD"), gt(incidents.timerDueAt, dueAt)))
    .returning({ id: incidents.id });
  if (changed.length === 0) {
    return false;
  }
  await recordIncidentEvent(tx, {
    incidentId: incident.id,
    kind: "STEP_CHANGED",
    detail: { reason: CALL_HOLD_UNREACHED_REASON, step: 2, fromPhase: "CALL_HOLD", toPhase: "CALL_HOLD", waitSec, failedNotificationCount: sent.length },
    occurredAt: now,
  });
  // 처음 등록한 5분 타이머(`seq` 0)와 중복 방지 키가 겹치지 않게 `seq` 1로 넣습니다. 앞당기기는 보류마다 한 번입니다(위 조건부 업데이트).
  await enqueueEscalationTimer(ctx, { incidentId: incident.id, traceId: incident.traceId, step: 2, phase: "CALL_HOLD", dueAt, delaySec: waitSec, seq: 1 });
  deps.logger.warn("119 보류 중 담당자 전원에게 알림이 닿지 않아 재확인을 앞당김", { traceId: incident.traceId, incidentId: incident.id, waitSec });
  return true;
}

type ChainPushDecision =
  | { kind: "DONE"; reason: DlqHandledReason; claimed: boolean }
  /**
   * 키를 남기지 않고 커밋함. 119 접수를 부른 뒤 키를 남깁니다.
   * `path`: 2차 담당자 발송 실패(`SECOND_STEP`, "[위험 지속]" 알림 전원 실패 포함) 또는 늦게 모두 실패한 보류 알림(`LATE_HOLD_ALERTS`, 부록 B 311번).
   */
  | { kind: "NEEDS_119"; incidentId: string; isRejectedInCallHold: boolean; path: "SECOND_STEP" | "LATE_HOLD_ALERTS" };

/** 단계 발송 실패(1차·2차 담당자). */
async function handleChainPush(deps: DlqProcessorDeps, message: Extract<QueueMessage, { type: "PUSH_SEND" }>, step: Step): Promise<DlqOutcome> {
  const { notificationId } = message.payload;
  const decision = await deps.outbox.transaction(async (ctx: OutboxContext): Promise<ChainPushDecision | { kind: "DUPLICATE" }> => {
    const { tx } = ctx;
    if (await isClaimed(tx, message)) {
      return { kind: "DUPLICATE" };
    }
    const [notification] = await tx
      .select({ incidentId: notifications.incidentId, createdAt: notifications.createdAt })
      .from(notifications)
      .where(eq(notifications.id, notificationId))
      .limit(1);
    const incidentId = message.incidentId ?? notification?.incidentId ?? null;
    if (!notification || incidentId === null) {
      return { kind: "DONE", reason: "ALREADY_ADVANCED", claimed: await claimKey(tx, message) };
    }
    // 사건 행을 잠급니다. 같은 사건의 다른 DLQ 메시지(1·2차 동시 알림의 다른 대상자)와 차례로 판단하게 합니다.
    const [incident] = await tx.select().from(incidents).where(eq(incidents.id, incidentId)).for("update");
    const now = await dbNow(tx);
    if (!incident) {
      return { kind: "DONE", reason: "ALREADY_ADVANCED", claimed: await claimKey(tx, message) };
    }
    if (isStale(message, now, deps.alert)) {
      // 오래된 발송 메시지만 보고 2차 전이나 119로 넘기지 않습니다(F-ESC-08 3번). 사건은 주기 점검이 늦어진 사건 규칙으로 이어 갑니다.
      await recordDlqResult(tx, notificationId, "STALE_HELD");
      return { kind: "DONE", reason: "STALE_HELD", claimed: await claimKey(tx, message) };
    }
    if (step === 1) {
      const result = await escalateToSecond(ctx, { alert: deps.alert, logger: deps.logger }, incident, now, "PUSH_FAILED");
      const isAdvanced = result.kind === "ADVANCED";
      await recordDlqResult(tx, notificationId, isAdvanced ? "ADVANCED" : "ALREADY_ADVANCED");
      return { kind: "DONE", reason: isAdvanced ? "ADVANCED_TO_SECOND" : "ALREADY_ADVANCED", claimed: await claimKey(tx, message) };
    }

    // 2차 담당자 발송 실패.
    const group = await notEligibleAlertGroupOf(tx, incident.id, notificationId);
    const holds = await callHoldsOf(tx, incident.id);
    const isHoldAlert = holds.some((hold) => hold.alertIds?.includes(notificationId) === true);
    if (incident.timerPhase === "CALL_HOLD") {
      // 119 보류 중인 사건의 `step` 2 담당자 발송 실패(보류 알림, "[위험 지속]" 알림, 그 밖)는 2차 담당자 발송 실패로 읽지 않습니다(F-ESC-04 표, 부록 B 300·306번).
      // 보류에 들어간 뒤 보낸 알림이 담당자 전원에게 닿지 않았으면 보류 마감을 앞당기고, 아니면 보류가 끝난 뒤 `CALL_HOLD` 처리기의 재확인이 이어 갑니다.
      await markNotificationFailed(tx, { notificationId, reason: null });
      await advanceHoldIfUnreached(ctx, deps, { incident, notificationId, holds, now });
      await recordDlqResult(tx, notificationId, "ALREADY_ADVANCED");
      return { kind: "DONE", reason: "CALL_HELD", claimed: await claimKey(tx, message) };
    }
    if (isHoldAlert || (group === null && holds.some((hold) => hold.alertIds === null))) {
      // 보류가 끝난 뒤 처리된 보류 알림의 발송 실패도 119 전환의 근거가 아닙니다. 119로 갈지는 보류 뒤의 재확인이 정합니다(부록 B 305번).
      // 사건의 다음 동작(`RECHECK`, 비어 있음 등)은 보지 않고 사건 이력의 알림 행 ID로 가립니다.
      // #546 배포 전에 들어간 보류는 이력에 알림 행 ID가 없어, 그런 보류가 있던 사건의 `step` 2 담당자 발송 실패("[위험 지속]" 알림 제외)는 보류 알림으로 봅니다([제안]).
      if (isHoldAlert) {
        // 예외(부록 B 311번, #566): 보류 끝 재확인이 "위험 지속인데 자동 신고 조건 미달"로 끝난 뒤, 이 실패로 보류 알림과 이 사건의 "[위험 지속]" 알림
        // (보류 전에 만든 것 포함)이 모두 실패했으면 아무도 사건을 모르는 채 멈추므로 307번대로 119로 넘깁니다. 판정에 이 알림의 실패를 넣으려고 먼저 `FAILED`로 남깁니다.
        // 사건 행을 잠근 뒤 보므로, 다른 보류 알림의 실패나 보류 끝 재확인 처리기(같은 행을 잠금)와 차례로 판정합니다.
        await markNotificationFailed(tx, { notificationId, reason: null });
        if (await isLateHoldAlertsUnreached(tx, { incident, holds })) {
          return { kind: "NEEDS_119", incidentId: incident.id, isRejectedInCallHold: true, path: "LATE_HOLD_ALERTS" };
        }
      }
      await recordDlqResult(tx, notificationId, "ALREADY_ADVANCED");
      return { kind: "DONE", reason: "CALL_HELD", claimed: await claimKey(tx, message) };
    }
    if (group === null && holds.length > 0 && incident.status === "NOTIFYING_2ND") {
      // 보류를 거친 사건(부록 B 309번, #566): 보류 끝의 재확인을 시작하기 전에 만든 일반 2차 알림의 발송 실패를 보류가 끝난 뒤 처리하면
      // 바로 119로 넘기지 않습니다. 새 재확인을 따로 시작하지 않고 보류 끝의 재확인이 정합니다(진행 중이면 그 결과, 판정이 났으면 그 처리 그대로. [제안]).
      // 가르는 방법: 알림 행을 만든 시각(`created_at`)이 보류 끝 이력(`CALL_HOLD` → `RECHECK`)의 시각보다 이르면 보류 끝 전에 만든 알림입니다.
      // 보류가 끝난 뒤에 만든 2차 알림(재확인이 판정한 뒤 복구하며 다시 보낸 알림 등)은 그 뒤에 만들어져 지금 규칙(바로 119)을 따릅니다.
      const holdEndedAt = await holdEndedAtOf(tx, incident.id);
      if (holdEndedAt !== null && notification.createdAt < holdEndedAt) {
        await markNotificationFailed(tx, { notificationId, reason: null });
        await recordDlqResult(tx, notificationId, "ALREADY_ADVANCED");
        return { kind: "DONE", reason: "CALL_HELD", claimed: await claimKey(tx, message) };
      }
    }
    if (group !== null) {
      // "[위험 지속] 확인 필요" 동시 알림: 대상자 전원이 실패했을 때만 119입니다(F-ESC-04 표, 부록 B 277번).
      await markNotificationFailed(tx, { notificationId, reason: null });
      const others = group.filter((id) => id !== notificationId);
      const states = others.length === 0 ? [] : await tx.select({ status: notifications.status }).from(notifications).where(inArray(notifications.id, others));
      if (states.some((row) => (RECEIVED_STATUSES as readonly string[]).includes(row.status))) {
        await recordDlqResult(tx, notificationId, "ALREADY_ADVANCED");
        return { kind: "DONE", reason: "OTHER_RECIPIENT_RECEIVED", claimed: await claimKey(tx, message) };
      }
      if (states.some((row) => row.status === "QUEUED")) {
        // 다른 대상자는 아직 재시도 중입니다. 마지막으로 DLQ에 오는 메시지가 판단합니다(사건 행을 잠가 차례로 봄).
        return { kind: "DONE", reason: "WAITING_OTHER_RECIPIENTS", claimed: await claimKey(tx, message) };
      }
    }
    // 119는 접수 공통 함수의 트랜잭션에서 바꿉니다. 여기서는 키를 남기지 않고 끝냅니다.
    await markNotificationFailed(tx, { notificationId, reason: null });
    // 부르기 전에 다른 발송 실패가 사건을 먼저 보류에 넣을 수 있어, 접수 함수도 사건을 잠근 뒤 보류 중인지 다시 봅니다("[위험 지속]" 알림은 제외).
    return { kind: "NEEDS_119", incidentId: incident.id, isRejectedInCallHold: group === null, path: "SECOND_STEP" };
  });

  if (decision.kind === "DUPLICATE") {
    return { kind: "DUPLICATE" };
  }
  if (decision.kind === "DONE") {
    return decision.claimed ? { kind: "HANDLED", reason: decision.reason } : { kind: "DUPLICATE" };
  }

  if (!deps.report119) {
    throw new Report119UnavailableError();
  }
  const result = await deps.report119(deps.outbox, {
    incidentId: decision.incidentId,
    trigger: "PUSH_FAILED",
    ...(decision.isRejectedInCallHold ? { isRejectedInCallHold: true } : {}),
  });
  // 접수(성공·실패 모두 사건은 `ESCALATED_119`)나 1단계의 보류(점수 불일치·하루 상한)는 이번 호출이 사건을 바꾼 것입니다.
  const isChanged = result.kind !== "NO_CHANGE" || result.reason === "HELD";
  const claimed = await deps.db.transaction(async (tx) => {
    await recordDlqResult(tx, notificationId, isChanged ? "ADVANCED" : "ALREADY_ADVANCED");
    return claimKey(tx, message);
  });
  if (!claimed) {
    return { kind: "DUPLICATE" };
  }
  deps.logger.info(
    decision.path === "LATE_HOLD_ALERTS"
      ? "DLQ: 보류 끝 재확인 뒤 보류 알림과 \"[위험 지속]\" 알림이 모두 실패해 119 접수 공통 함수를 부름"
      : "DLQ: 2차 담당자 발송 실패로 119 접수 공통 함수를 부름",
    {
      traceId: message.traceId,
      incidentId: decision.incidentId,
      result: result.kind === "NO_CHANGE" ? result.reason : result.kind,
    },
  );
  const reason: DlqHandledReason = !isChanged ? "ALREADY_ADVANCED" : result.kind === "NO_CHANGE" ? "CALL_HELD" : "ESCALATED_119";
  return { kind: "HANDLED", reason };
}

/** 타이머: 긴급 큐에 한 번 다시 넣습니다. 다시 DLQ로 오면(키가 이미 있음) 알리고 주기 점검에 맡깁니다. */
async function handleTimer(deps: DlqProcessorDeps, message: QueueMessage, body: string): Promise<DlqOutcome> {
  if (await isClaimed(deps.db, message)) {
    return { kind: "HANDLED", reason: "TIMER_RETRY_FAILED" };
  }
  // 같은 본문을 그대로 넣습니다. 워커는 처리하지 못한 타이머의 중복 방지 키를 남기지 않았으므로 다시 처리합니다.
  await deps.sqs.send("EMERGENCY", body);
  const claimed = await deps.db.transaction((tx) => claimKey(tx, message));
  return claimed ? { kind: "HANDLED", reason: "TIMER_REQUEUED" } : { kind: "DUPLICATE" };
}

/** 체인에 영향이 없는 메시지. 보호자·일반 알림이면 알림을 `FAILED`로 남깁니다. */
async function handleNoChainEffect(deps: DlqProcessorDeps, message: QueueMessage): Promise<DlqOutcome> {
  const claimed = await deps.db.transaction(async (tx) => {
    if (message.type === "PUSH_SEND") {
      await markNotificationFailed(tx, { notificationId: message.payload.notificationId, reason: null });
    }
    return claimKey(tx, message);
  });
  return claimed ? { kind: "HANDLED", reason: "NO_CHAIN_EFFECT" } : { kind: "DUPLICATE" };
}

function alertKindOf(reason: DlqHandledReason): OpsAlertKind {
  return reason === "ESCALATED_119" ? "EMERGENCY_CALL_BY_SEND_FAILURE" : "DLQ_MESSAGE_HANDLED";
}

/**
 * DLQ 메시지 하나를 처리합니다. 처리했거나 다른 처리기가 먼저 처리했으면 DLQ에서 지우고, 처리하지 못했으면 남깁니다.
 * 운영 알림은 처리한 쪽(키를 먼저 남긴 쪽)만 한 번 보냅니다. 메시지 내용과 개인정보는 알림·로그에 넣지 않습니다.
 */
export async function processDlqMessage(deps: DlqProcessorDeps, received: ReceivedMessage): Promise<DlqOutcome> {
  const { logger } = deps;
  const remove = async (): Promise<void> => {
    try {
      await deps.sqs.delete("EMERGENCY_DLQ", received.receiptHandle);
    } catch {
      // 지우지 못하면 DLQ 가시성 뒤 다시 보이고, 처리 키가 있어 알리지 않고 지웁니다.
      logger.warn("DLQ 메시지 삭제 실패, 다시 받으면 처리 키가 막음", { sqsMessageId: received.sqsMessageId });
    }
  };

  const parsed = parseQueueMessage(received.body);
  if (!parsed.ok) {
    logger.error("DLQ: 모르는 메시지라 알리고 지움", { sqsMessageId: received.sqsMessageId, reason: parsed.reason });
    await deps.sendOpsAlert({ kind: "DLQ_MESSAGE_HANDLED", subjectId: null, messageType: null, stage: null, reason: "UNKNOWN_MESSAGE", discriminator: received.sqsMessageId.slice(0, 64) });
    await remove();
    return { kind: "HANDLED", reason: "UNKNOWN_MESSAGE" };
  }
  const message = parsed.message;
  const step = chainStepOf(message);
  const fields = { traceId: message.traceId, messageType: message.type, ...(message.incidentId ? { incidentId: message.incidentId } : {}), ...(step !== null ? { step } : {}) };

  let outcome: DlqOutcome;
  try {
    if (message.type === "PUSH_SEND" && step !== null) {
      outcome = await handleChainPush(deps, message, step);
    } else if (message.type === "ESCALATION_TIMER") {
      outcome = await handleTimer(deps, message, received.body);
    } else {
      outcome = await handleNoChainEffect(deps, message);
    }
  } catch (error) {
    // DB 장애, 119 접수 함수 꺼짐 등. 아무것도 확정하지 않고 DLQ에 남깁니다. DLQ 가시성(5분) 뒤 다시 보입니다.
    const reason = error instanceof Report119UnavailableError ? "CALL_FUNCTION_OFF" : "PROCESSING_FAILED";
    logger.error("DLQ: 처리하지 못해 DLQ에 남김", { ...fields, reason, error: error instanceof Error ? error.name : "UNKNOWN" });
    await deps.sendOpsAlert({
      kind: "DLQ_MESSAGE_HANDLED",
      subjectId: message.incidentId,
      messageType: message.type,
      stage: step,
      reason,
      discriminator: `${message.messageId}:KEPT`,
      traceId: message.traceId,
    });
    return { kind: "KEPT" };
  }

  if (outcome.kind === "HANDLED") {
    logger.info("DLQ: 메시지를 처리함", { ...fields, reason: outcome.reason });
    await deps.sendOpsAlert({
      kind: alertKindOf(outcome.reason),
      subjectId: message.incidentId,
      messageType: message.type,
      stage: step,
      reason: outcome.reason,
      // 같은 메시지는 처리기 2대가 받아도 한 번만 알립니다. 타이머를 다시 넣고 또 온 경우는 따로 한 번 알립니다.
      discriminator: outcome.reason === "TIMER_RETRY_FAILED" ? `${message.messageId}:RETRY` : message.messageId,
      traceId: message.traceId,
    });
  } else {
    logger.info("DLQ: 다른 처리기가 먼저 처리해 지움", fields);
  }
  await remove();
  return outcome;
}

export interface DlqConsumer {
  stop(options?: { timeoutMs?: number }): Promise<void>;
}

/** 긴급 DLQ를 롱 폴링으로 읽어 메시지마다 `processDlqMessage`로 처리합니다. 한 메시지의 실패가 같이 받은 다른 메시지를 막지 않습니다. */
export function startDlqConsumer(deps: DlqProcessorDeps & { sqs: Pick<SqsGateway, "delete" | "send" | "receive">; errorDelayMs?: number }): DlqConsumer {
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      try {
        const received = await deps.sqs.receive("EMERGENCY_DLQ", 10);
        await Promise.all(
          received.map(async (message) => {
            try {
              await processDlqMessage(deps, message);
            } catch (error) {
              deps.logger.error("DLQ: 처리 중 오류, 지우지 않고 둠", { sqsMessageId: message.sqsMessageId, reason: error instanceof Error ? error.name : "UNKNOWN" });
            }
          }),
        );
      } catch (error) {
        deps.logger.error("DLQ에서 받지 못함, 잠시 쉬고 다시 받음", { reason: error instanceof Error ? error.name : "UNKNOWN" });
        await new Promise((resolve) => setTimeout(resolve, deps.errorDelayMs ?? 1000));
      }
    }
  })();
  return {
    async stop(options = {}) {
      stopped = true;
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, options.timeoutMs ?? 5000);
      });
      try {
        await Promise.race([loop, limit]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
