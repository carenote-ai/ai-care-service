import type { QueueMessage, Step } from "@ai-care/contracts";
import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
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
import { createEscalationPhaseRegistry, runEscalationPhase, type EscalationPhaseRegistry, type EscalationRunResult, type IncidentRow } from "./phase-registry.js";
import { isOverResumeLimit, notifyIncidentNotResumed, withResumeRules, type ResumeRulesDeps } from "./resume-rules.js";
import { CALL_HOLD_UNREACHED_REASON } from "./call-gate.js";
import {
  callHoldsOf,
  failedAlertsSinceHoldOf,
  holdEndedAtOf,
  isLateHoldAlertsUnreached,
  NOT_ELIGIBLE_ALERT_NOTIFICATIONS_KEY,
  type CallHoldRecord,
} from "./call-hold-unreached.js";
import { createStepTimeoutHandlers, escalateToSecond, type StepTimeoutConfig } from "./step-timeout.js";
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
// | "[위험 지속] 확인 필요" 알림(`step` 2)   | 같은 사건의 이 알림 대상자 전원이 실패했을 때만 119(명세 v0.19 `[제안]`, 부록 B 277번). 누가 받았으면 넘기지 않음. 보류 중이면 위 두 줄을 따름. 만든 지 `alert.stale_message_min` 넘었어도 아래 313번 예외로 이 판정을 먼저 봄 |
// |   적용 범위: 사건이 2차 진행 중(`NOTIFYING_2ND`)이고 다음 동작이 비어 있을 때만. 늦든 늦지 않든 같음(부록 B 314번, #589, `isNotEligibleAlertInScope`) | 범위 밖(재확인 중·미룸 등 다음 동작이 있음, 닫힘, 119)이면 전원 실패여도 119로 넘기지 않음(`ALREADY_ADVANCED`). 주기 점검이 이어 감 |
// | 만든 지 `alert.stale_message_min` 넘은 단계 발송 | 넘기지 않음(`STALE_HELD`). 사건은 주기 점검의 늦어진 사건 규칙(#107)이 이어 감 |
// |   예외: 119 보류 알림이면 위 311번 예외를 먼저 봄(부록 B 312번, #579) | 311번 조건을 모두 만족하면 119 접수 공통 함수(사유 `PUSH_FAILED`). 아니면 `STALE_HELD` |
// |   단, 감지된 지 `alert.resume_limit_hour` 넘은 사건 | 311번 조건을 모두 만족하면 119 대신 F-ESC-08 4번(1·2차 담당자 `INCIDENT_NOT_RESUMED`, 운영 `INCIDENT_STALE_24H`, 사건마다 한 번). 결과는 `STALE_HELD` |
// |   예외: "[위험 지속]" 알림이고 사건이 보류 중이 아닌 2차 진행 중, 다음 동작 없음(부록 B 313번, #583) | 277번 판정을 먼저 봄. 전원 실패면 119 접수 공통 함수(사유 `PUSH_FAILED`), 발송 중인 대상자가 있으면 `WAITING_OTHER_RECIPIENTS`, 누가 받았으면 `STALE_HELD` |
// |   단, 감지된 지 `alert.resume_limit_hour` 넘은 사건 | 전원 실패면 119 대신 F-ESC-08 4번(위와 같음, 사건마다 한 번). 결과는 `STALE_HELD`. 누가 받았으면 그 알림 없이 `STALE_HELD` |
// | 보호자·일반 알림의 `PUSH_SEND`           | 알림만 `FAILED`. 체인에 영향 없음                                    |
// | `ESCALATION_TIMER`                       | 긴급 큐에 넣지 않고 같은 타이머 처리 함수(`runEscalationPhase`)를 DLQ 처리기에서 1번 실행. 실패하면 알리고 주기 점검에 맡김. 다시 오면 실행·알림 없이 지움(#522) |
// | 그 밖(`INCIDENT_CLOSED`, `LIVE_ROOM_CLOSE`, `LINK_EXPIRE` 등) | 119 없음, 알림만                                    |
//
// 단계 발송은 `step`이 있고 `target`이 `ASSIGNEE`인 `PUSH_SEND`뿐입니다(F-ESC-04 8번). 그 밖의 발송 실패는 119로 가지 않습니다.
//
// DLQ 처리기 2대가 같은 메시지를 받아도 한 번만 처리하고 알리도록, 처리한 메시지는 `processed_messages`에 `DLQ:{messageId}` 키로 남깁니다.
// 키를 먼저 남긴 쪽만 알립니다. 상태를 바꾸는 일(2차 전이, 119 접수)은 모두 조건부 업데이트라 겹쳐 불러도 한 번만 바뀝니다.
// 119 접수는 접수 공통 함수가 자기 트랜잭션을 엽니다. 접수 함수가 사건을 바꾸면(접수 기록, 보류·미룸) 그 트랜잭션 안에서 결과(`ADVANCED`)와 키를 남깁니다(#522).
// 처리기 2대가 같은 메시지로 둘 다 접수 함수를 불러도 사건을 바꾼 쪽이 키를 먼저 남기므로, 결과 기록과 운영 알림이 실제로 바꾼 쪽의 것이 됩니다.
// 접수 함수가 아무것도 바꾸지 않았으면 끝난 뒤에 키를 남깁니다. 부르기 전에 멈추면 키가 없어 다시 처리하고, 접수 함수는 이미 접수한 사건이면 아무것도 하지 않습니다.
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
  /** DLQ에 온 타이머를 같은 처리 함수로 1번 실행해 사건을 넘김(#522) */
  | "TIMER_RERUN"
  /** 타이머를 다시 실행하지 못함(처리 함수 실패, DLQ 처리기에 처리기가 없는 다음 동작, 사건 ID 없음). 주기 점검에 맡김 */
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
  /** DLQ에서 지웁니다. 타이머는 긴급 큐에 다시 넣지 않습니다(#522). */
  sqs: Pick<SqsGateway, "delete">;
  alert: Pick<DetectionConfig["alert"], "read_timeout_sec" | "stale_message_min" | "call_hold_unreached_wait_sec" | "resume_limit_hour">;
  logger: Logger;
  sendOpsAlert: SendOpsAlert;
  /**
   * 119(모의) 접수 공통 함수(#104 `EmergencyCall.report`). 꺼져 있으면 단계 2 발송 실패를 처리하지 못해 DLQ에 남깁니다.
   * `hooks.onChanged`는 요청의 `onChanged`로 넘깁니다(`(outbox, request, hooks) => report(outbox, { ...request, ...hooks })`, #522).
   */
  report119: ((outbox: Outbox, request: EmergencyCallRequest, hooks?: Pick<EmergencyCallRequest, "onChanged">) => Promise<EmergencyCallResult>) | null;
  /** DLQ에 온 타이머를 실행할 처리기 묶음(`createDlqPhaseRegistry`). 없으면 타이머를 실행하지 않고 알린 뒤 주기 점검에 맡깁니다. */
  registry?: EscalationPhaseRegistry | null;
}

/**
 * DLQ 처리기가 DLQ에 온 타이머를 직접 실행할 때 쓰는 처리기 묶음(#522, 명세 03 F-ESC-04 "DLQ에 들어온 타이머를 다시 처리하는 방법과 횟수").
 * 긴급 워커·주기 점검과 같은 처리 함수(`createStepTimeoutHandlers`)와 같은 늦어진 사건 규칙(`withResumeRules`)입니다.
 * DLQ 처리기는 재확인 판정 자료(Redis)에 닿지 않아(인프라 SPEC-apps `REDIS_URL`은 api·worker만) 확인·조치(`READ`·`ACTION`) 만료만 실행합니다.
 * - 2단계 만료는 재확인을 시작하되(상태·재확인 타이머) 감지 기기에 요청은 보내지 않습니다. 긴급 워커의 재확인 처리기가 "판정 불가"로 보고 새 좌표를 요청하므로
 *   재확인 없이 119로 가지 않습니다(`StepTimeoutDeps.requester` 설명).
 * - 그 밖의 다음 동작(재확인·119 보류·접수 재시도 등)은 실행하지 않고 운영에 알린 뒤 주기 점검(#107)에 맡깁니다.
 */
export function createDlqPhaseRegistry(deps: ResumeRulesDeps & { alert: StepTimeoutConfig & ResumeRulesDeps["alert"] }): EscalationPhaseRegistry {
  return withResumeRules(createEscalationPhaseRegistry(createStepTimeoutHandlers({ alert: deps.alert, logger: deps.logger })), deps);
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

/**
 * 접수 함수가 사건을 바꾼 쪽의 결과(`ADVANCED`)를 남깁니다. 다른 처리기가 `ALREADY_ADVANCED`를 먼저 남겼어도 `ADVANCED`로 덮어씁니다(그 반대는 하지 않음).
 * 사건을 바꾼 쪽이 키를 먼저 남기므로 보통은 비어 있습니다.
 */
async function recordAdvanced(tx: DbExecutor, notificationId: string): Promise<void> {
  const changed = await markNotificationFailed(tx, { notificationId, reason: null, dlqResult: "ADVANCED" });
  if (!changed) {
    await tx
      .update(notifications)
      .set({ dlqResult: "ADVANCED" })
      .where(and(eq(notifications.id, notificationId), or(isNull(notifications.dlqResult), eq(notifications.dlqResult, "ALREADY_ADVANCED"))));
  }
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
 * 사건 행을 잠근 뒤의 DB 시각(`clock_timestamp()`). `dbNow`(트랜잭션 시작 시각)와 달리 잠금을 기다린 시간이 들어갑니다.
 * 먼저 트랜잭션을 시작하고 잠금을 늦게 얻은 처리기가 앞선 처리기보다 이른 마감을 계산하지 않게 합니다(부록 B 306번 "보류마다 한 번", #725).
 */
async function lockedDbNow(tx: Pick<DbExecutor, "execute">): Promise<Date> {
  const result = await tx.execute<{ now: Date | string }>(sql`SELECT clock_timestamp() AS now`);
  return new Date(result.rows[0]!.now);
}

/**
 * 119 보류 중 담당자 전원에게 닿지 않았으면 보류 마감을 `alert.call_hold_unreached_wait_sec` 뒤로 앞당깁니다(F-ESC-03, 부록 B 306번).
 * 판정: 보류에 들어간 뒤 보낸 알림이 모두 `FAILED`(`failedAlertsSinceHoldOf`, 재확인 처리기의 부록 B 307번과 같은 판정). 아직 발송 중인 알림이 있으면 그 알림의 마지막 실패가 판정합니다(사건 행을 잠가 차례로 봄).
 * 마감은 조건부 업데이트로 앞당깁니다. 원래 마감이 더 이르거나, 이미 앞당겼으면(뒤늦게 온 실패) 바꾸지 않습니다.
 * 판정한 때는 사건 행을 잠근 뒤의 시각(`lockedDbNow`)입니다. 트랜잭션 시작 시각으로 재면 잠금을 늦게 얻은 처리기의 마감이 앞선 처리기보다 일러
 * 조건부 업데이트를 다시 통과합니다(#725).
 * 앞당긴 마감의 `CALL_HOLD` 타이머를 같은 트랜잭션에 넣습니다. 원래 5분 타이머는 마감이 달라 지난 타이머로 버려집니다.
 */
async function advanceHoldIfUnreached(
  ctx: OutboxContext,
  deps: Pick<DlqProcessorDeps, "alert" | "logger">,
  input: { incident: typeof incidents.$inferSelect; notificationId: string; holds: CallHoldRecord[] },
): Promise<boolean> {
  const { tx } = ctx;
  const { incident } = input;
  const sent = await failedAlertsSinceHoldOf(tx, incident.id, input.holds);
  if (sent === null || !sent.includes(input.notificationId)) {
    return false;
  }
  const now = await lockedDbNow(tx);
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
  /**
   * `notResumed`: 이 처리가 F-ESC-08 4번 알림을 보낸 사건(부록 B 312번 한계 #579, 313번 한계 #583). 커밋한 뒤 운영에 `INCIDENT_STALE_24H`를 보냅니다.
   * `notResumedVia`: 운영 알림의 사유·구분 값. 없으면 312번(`LATE_HOLD_ALERTS`)입니다.
   */
  | {
      kind: "DONE";
      reason: DlqHandledReason;
      claimed: boolean;
      notResumed?: Pick<IncidentRow, "id" | "traceId">;
      notResumedVia?: typeof LATE_HOLD_ALERTS_NOT_RESUMED | typeof LATE_DANGER_ALERTS_NOT_RESUMED;
    }
  /**
   * 키를 남기지 않고 커밋함. 119 접수를 부른 뒤 키를 남깁니다.
   * `path`: 2차 담당자 발송 실패(`SECOND_STEP`, "[위험 지속]" 알림 전원 실패 포함) 또는 늦게 모두 실패한 보류 알림(`LATE_HOLD_ALERTS`, 부록 B 311번).
   */
  | { kind: "NEEDS_119"; incidentId: string; isRejectedInCallHold: boolean; path: "SECOND_STEP" | "LATE_HOLD_ALERTS" };

/** 부록 B 312번 한계로 F-ESC-08 4번 알림을 보낸 사건의 운영 알림 사유·구분 값. 24시간 처리(`resume-rules.ts`)의 `NOT_RESUMED_{다음 동작}`과 같은 모양입니다. */
const LATE_HOLD_ALERTS_NOT_RESUMED = "LATE_HOLD_ALERTS";

/**
 * 늦은(만든 지 `alert.stale_message_min` 넘은) `step` 2 담당자 발송 실패가 119 보류 알림이면, 늦은 메시지 규칙보다 부록 B 311번을 먼저 봅니다(부록 B 312번, #579).
 * 늦은 메시지 규칙(F-ESC-08 3번)이 막는 것은 재확인 없이 119로 가는 지름길인데, 311번은 보류 끝 재확인을 이미 거친 뒤입니다.
 * 이 규칙이 없으면 다음 동작이 비어 있는 사건(주기 점검이 다시 잡지 않음)이 담당자 모르게 멈춥니다.
 * - 보류 알림이 아니거나 311번 조건을 하나라도 만족하지 않으면 `null`: 부르는 쪽이 지금처럼 `STALE_HELD`로 끝냅니다.
 * - 311번 조건을 모두 만족하면 311번 경로와 같은 `NEEDS_119`(`LATE_HOLD_ALERTS`)입니다. 판정에 이 알림의 실패를 넣으려고 먼저 `FAILED`로 남기는 것도 같습니다.
 * - 단, 사건이 감지된 지 `alert.resume_limit_hour`를 넘었으면 119 대신 F-ESC-08 4번(1·2차 담당자 `INCIDENT_NOT_RESUMED`, 커밋 뒤 운영 `INCIDENT_STALE_24H`)이고 결과는 `STALE_HELD`입니다.
 *   사건 상태와 다음 동작(이미 비어 있음)은 바꾸지 않습니다(F-ESC-08 7번). 사건 행을 잠근 채 이 사건의 `INCIDENT_NOT_RESUMED` 알림이 이미 있는지 보고, 없을 때만 보내 사건마다 한 번입니다.
 * 부르는 쪽이 사건 행을 잠근 뒤 부르므로 DLQ 처리기 2대나 보류 끝 재확인 처리기와 차례로 판정합니다.
 * "[위험 지속]" 알림(부록 B 277번)의 늦은 실패는 여기서 보지 않습니다(#583이 같은 자리에 더할 수 있게 이 함수로 나눔).
 */
async function decideLateHoldAlert(
  ctx: OutboxContext,
  deps: Pick<DlqProcessorDeps, "alert" | "logger">,
  input: { message: Extract<QueueMessage, { type: "PUSH_SEND" }>; incident: typeof incidents.$inferSelect; now: Date },
): Promise<ChainPushDecision | null> {
  const { tx } = ctx;
  const { message, incident, now } = input;
  const { notificationId } = message.payload;
  const holds = await callHoldsOf(tx, incident.id);
  if (!holds.some((hold) => hold.alertIds?.includes(notificationId) === true)) {
    return null;
  }
  await markNotificationFailed(tx, { notificationId, reason: null });
  if (!(await isLateHoldAlertsUnreached(tx, { incident, holds }))) {
    return null;
  }
  if (!isOverResumeLimit(incident, now, deps.alert)) {
    return { kind: "NEEDS_119", incidentId: incident.id, isRejectedInCallHold: true, path: "LATE_HOLD_ALERTS" };
  }
  await recordDlqResult(tx, notificationId, "STALE_HELD");
  // 키를 먼저 남깁니다. 다른 처리기가 같은 메시지를 먼저 처리했으면(키가 이미 있음) 알리지 않습니다.
  const claimed = await claimKey(tx, message);
  if (!claimed) {
    return { kind: "DONE", reason: "STALE_HELD", claimed };
  }
  const [already] = await tx
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(eq(notifications.incidentId, incident.id), eq(notifications.type, "INCIDENT_NOT_RESUMED")))
    .limit(1);
  if (already) {
    return { kind: "DONE", reason: "STALE_HELD", claimed };
  }
  await notifyIncidentNotResumed(ctx, incident);
  deps.logger.warn("DLQ: 24시간이 넘은 사건이라 늦게 모두 실패한 보류 알림을 119로 넘기지 않고 잇지 않은 사건으로 알림", {
    traceId: incident.traceId,
    incidentId: incident.id,
  });
  return { kind: "DONE", reason: "STALE_HELD", claimed, notResumed: incident };
}

/**
 * "[위험 지속] 확인 필요" 알림(부록 B 277번)이 전원 실패했을 때 119(모의)로 넘길 수 있는 사건인가(F-ESC-04 표의 "적용 범위", 부록 B 313·314번).
 * 사건이 2차 진행 중(`NOTIFYING_2ND`)이고 다음 동작(`timer_phase`)이 비어 있을 때만입니다. 늦은 경우(313번, `decideLateNotEligibleAlert`)와
 * 늦지 않은 경우(314번, `handleChainPush`의 277번 분기)가 이 함수 하나를 씁니다.
 * 다음 동작이 있는 사건(`RECHECK`·`CAP_DEFERRED` 등)은 주기 점검(F-ESC-09)이 이어 가고, 닫혔거나 119로 넘어간 사건은 넘길 것이 없습니다.
 * 119 보류 중(`CALL_HOLD`)이면 부르는 쪽이 이보다 먼저 부록 B 300·306번을 따릅니다.
 */
function isNotEligibleAlertInScope(incident: Pick<IncidentRow, "status" | "timerPhase">): boolean {
  return incident.status === "NOTIFYING_2ND" && incident.timerPhase === null;
}

/** 부록 B 313번 한계로 F-ESC-08 4번 알림을 보낸 사건의 운영 알림 사유·구분 값(#583). 312번(`LATE_HOLD_ALERTS`)과 가립니다. */
const LATE_DANGER_ALERTS_NOT_RESUMED = "LATE_DANGER_ALERTS";

/**
 * 늦은(만든 지 `alert.stale_message_min` 넘은) `step` 2 담당자 발송 실패가 "[위험 지속] 확인 필요" 알림이면, 늦은 메시지 규칙보다 부록 B 277번 판정을 먼저 봅니다(부록 B 313번, #583).
 * 늦은 메시지 규칙(F-ESC-08 3번)이 막는 것은 재확인 없이 119로 가는 지름길인데, "[위험 지속]" 알림은 재확인을 거친 뒤에 보냅니다.
 * 이 규칙이 없으면 다음 동작이 비어 있는 사건(주기 점검이 다시 잡지 않음)이 담당자 모르게 멈춥니다.
 * - "[위험 지속]" 알림이 아니면 `null`: 부르는 쪽이 지금처럼 `STALE_HELD`로 끝냅니다.
 * - 사건이 2차 진행 중(`NOTIFYING_2ND`)이고 다음 동작이 비어 있을 때만 봅니다(`isNotEligibleAlertInScope`, 늦지 않은 경우와 같은 조건. 부록 B 314번).
 *   119 보류 중이면(부록 B 300·306번) 이 사건에 해당하지 않고, 다음 동작이 있는 사건(새 재확인 등)은 주기 점검이 이어 가며,
 *   닫혔거나 119로 넘어간 사건은 넘길 것이 없습니다. 모두 `null`입니다.
 * - 판정은 늦지 않은 277번 경로와 같습니다: 이 알림의 실패를 먼저 `FAILED`로 남기고, 다른 대상자가 받았으면 `null`(지금처럼 `STALE_HELD`),
 *   아직 발송 중(`QUEUED`)인 대상자가 있으면 `WAITING_OTHER_RECIPIENTS`(마지막 실패가 판정), 전원 실패면 277번 경로와 같은 `NEEDS_119`(`SECOND_STEP`)입니다.
 * - 단, 전원 실패라도 사건이 감지된 지 `alert.resume_limit_hour`를 넘었으면 119 대신 F-ESC-08 4번(1·2차 담당자 `INCIDENT_NOT_RESUMED`, 커밋 뒤 운영 `INCIDENT_STALE_24H`)이고
 *   결과는 `STALE_HELD`입니다. 사건 상태와 다음 동작은 바꾸지 않고, 이 사건의 `INCIDENT_NOT_RESUMED` 알림이 이미 있으면 보내지 않아 사건마다 한 번입니다(312번과 같은 방법).
 * 부르는 쪽이 사건 행을 잠근 뒤 부르므로 DLQ 처리기 2대가 같은 사건의 "[위험 지속]" 알림 실패를 함께 처리해도 차례로 판정합니다.
 */
async function decideLateNotEligibleAlert(
  ctx: OutboxContext,
  deps: Pick<DlqProcessorDeps, "alert" | "logger">,
  input: { message: Extract<QueueMessage, { type: "PUSH_SEND" }>; incident: typeof incidents.$inferSelect; now: Date },
): Promise<ChainPushDecision | null> {
  const { tx } = ctx;
  const { message, incident, now } = input;
  const { notificationId } = message.payload;
  if (!isNotEligibleAlertInScope(incident)) {
    return null;
  }
  const group = await notEligibleAlertGroupOf(tx, incident.id, notificationId);
  if (group === null) {
    return null;
  }
  await markNotificationFailed(tx, { notificationId, reason: null });
  const others = group.filter((id) => id !== notificationId);
  const states = others.length === 0 ? [] : await tx.select({ status: notifications.status }).from(notifications).where(inArray(notifications.id, others));
  if (states.some((row) => (RECEIVED_STATUSES as readonly string[]).includes(row.status))) {
    return null;
  }
  if (states.some((row) => row.status === "QUEUED")) {
    // 다른 대상자는 아직 재시도 중입니다. 마지막으로 DLQ에 오는 메시지가 판단합니다(사건 행을 잠가 차례로 봄).
    return { kind: "DONE", reason: "WAITING_OTHER_RECIPIENTS", claimed: await claimKey(tx, message) };
  }
  if (!isOverResumeLimit(incident, now, deps.alert)) {
    // 277번 경로와 같이 접수 함수가 보류 중인지 다시 보지 않습니다("[위험 지속]" 알림은 제외. 위에서 보류 중이 아님을 봄).
    return { kind: "NEEDS_119", incidentId: incident.id, isRejectedInCallHold: false, path: "SECOND_STEP" };
  }
  await recordDlqResult(tx, notificationId, "STALE_HELD");
  // 키를 먼저 남깁니다. 다른 처리기가 같은 메시지를 먼저 처리했으면(키가 이미 있음) 알리지 않습니다.
  const claimed = await claimKey(tx, message);
  if (!claimed) {
    return { kind: "DONE", reason: "STALE_HELD", claimed };
  }
  const [already] = await tx
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(eq(notifications.incidentId, incident.id), eq(notifications.type, "INCIDENT_NOT_RESUMED")))
    .limit(1);
  if (already) {
    return { kind: "DONE", reason: "STALE_HELD", claimed };
  }
  await notifyIncidentNotResumed(ctx, incident);
  deps.logger.warn("DLQ: 24시간이 넘은 사건이라 늦게 모두 실패한 \"[위험 지속]\" 알림을 119로 넘기지 않고 잇지 않은 사건으로 알림", {
    traceId: incident.traceId,
    incidentId: incident.id,
  });
  return { kind: "DONE", reason: "STALE_HELD", claimed, notResumed: incident, notResumedVia: LATE_DANGER_ALERTS_NOT_RESUMED };
}

/** 부록 B 312·313번 한계로 잇지 않은 사건을 운영에 알립니다(`INCIDENT_STALE_24H`, F-ESC-08 4번). 커밋한 뒤 부릅니다. */
async function sendNotResumedAlert(
  deps: Pick<DlqProcessorDeps, "sendOpsAlert">,
  incident: Pick<IncidentRow, "id" | "traceId">,
  via: typeof LATE_HOLD_ALERTS_NOT_RESUMED | typeof LATE_DANGER_ALERTS_NOT_RESUMED = LATE_HOLD_ALERTS_NOT_RESUMED,
): Promise<void> {
  await deps.sendOpsAlert({
    kind: "INCIDENT_STALE_24H",
    subjectId: incident.id,
    messageType: null,
    stage: 2,
    reason: `NOT_RESUMED_${via}`,
    discriminator: via,
    traceId: incident.traceId,
  });
}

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
      const late = step === 2 ? await decideLateHoldAlert(ctx, deps, { message, incident, now }) : null;
      if (late !== null) {
        return late;
      }
      // "[위험 지속]" 알림이면 부록 B 277번 판정을 먼저 봅니다(부록 B 313번, #583). 보류 알림이면 위에서 이미 봤고, 두 알림은 겹치지 않습니다.
      const lateDanger = step === 2 ? await decideLateNotEligibleAlert(ctx, deps, { message, incident, now }) : null;
      if (lateDanger !== null) {
        return lateDanger;
      }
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
      await advanceHoldIfUnreached(ctx, deps, { incident, notificationId, holds });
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
      // "[위험 지속] 확인 필요" 동시 알림: 대상자 전원이 실패했을 때만 119입니다(F-ESC-04 표, 부록 B 277번). 적용 범위 안의 사건만입니다(부록 B 314번, 아래).
      // 이 규칙은 명세 v0.19 `[제안]`(부록 B 277번)이라 확정 전입니다. 확정 때 바뀌면 여기와 위 처리 표의 줄을 함께 고칩니다(#522).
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
      if (!isNotEligibleAlertInScope(incident)) {
        // 전원 실패여도 적용 범위 밖이면 119로 넘기지 않습니다(F-ESC-04 표 "적용 범위", 부록 B 314번. 늦은 경우의 313번과 같은 조건).
        // 다음 동작이 있는 사건(재확인 중 등)은 주기 점검이 이어 가므로 진행 중인 재확인을 건너뛰지 않고, 닫혔거나 119로 넘어간 사건은 넘길 것이 없습니다.
        // 알림은 위에서 `FAILED`로 남겼고, 결과는 기존 값 `ALREADY_ADVANCED`(사건이 이미 다음 동작으로 갔거나 끝남)입니다.
        await recordDlqResult(tx, notificationId, "ALREADY_ADVANCED");
        return { kind: "DONE", reason: "ALREADY_ADVANCED", claimed: await claimKey(tx, message) };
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
    if (decision.notResumed) {
      // 이미 커밋됐습니다. 운영 알림이 실패해도 담당자 알림은 나갔으므로 다시 처리하지 않습니다(24시간 처리의 커밋 뒤 작업과 같음).
      try {
        await sendNotResumedAlert(deps, decision.notResumed, decision.notResumedVia);
      } catch (error) {
        deps.logger.error("DLQ: 잇지 않은 사건의 운영 알림 실패", { traceId: message.traceId, incidentId: decision.notResumed.id, reason: error instanceof Error ? error.name : "UNKNOWN" });
      }
    }
    return decision.claimed ? { kind: "HANDLED", reason: decision.reason } : { kind: "DUPLICATE" };
  }

  if (!deps.report119) {
    throw new Report119UnavailableError();
  }
  // 접수 함수가 사건을 바꾸면 그 트랜잭션 안에서 결과와 키를 남깁니다(#522). 처리기 2대가 같은 메시지로 둘 다 불러도
  // 바꾼 쪽이 키를 먼저 남기고, 바꾸지 못한 쪽(`NO_CHANGE`)은 아래에서 키를 남기지 못해 알리지 않습니다. 접수 함수를 부르는 순서·끝나는 순서와 상관없습니다.
  let changedClaim: boolean | null = null;
  const onChanged = async (tx: DbExecutor): Promise<void> => {
    await recordAdvanced(tx, notificationId);
    changedClaim = await claimKey(tx, message);
  };
  let result: EmergencyCallResult | null;
  try {
    result = await deps.report119(
      deps.outbox,
      { incidentId: decision.incidentId, trigger: "PUSH_FAILED", ...(decision.isRejectedInCallHold ? { isRejectedInCallHold: true } : {}) },
      { onChanged },
    );
  } catch (error) {
    // `onChanged`는 커밋 전에 불리므로, 그 뒤 커밋이 실패하면 사건 변경·결과·키가 모두 되돌아갑니다. 키가 실제로 남았는지 다시 봅니다(#522 검토).
    // 남지 않았으면 아무것도 확정되지 않은 것이라 던져 DLQ에 남깁니다(F-ESC-04 "DB를 확인할 수 없으면 DLQ에 남김"). DB를 볼 수 없으면 이 조회도 던집니다.
    if (changedClaim === null || !(await isClaimed(deps.db, message))) {
      throw error;
    }
    // 사건은 이미 119로 넘어가 커밋됐습니다(접수 기록이 남음). 그 뒤 접수 호출만 실패했으면 주기 점검이 접수를 다시 시도합니다(#292).
    deps.logger.error("DLQ: 119로 넘긴 뒤 접수 호출이 실패함, 주기 점검이 접수를 다시 시도함", {
      traceId: message.traceId,
      incidentId: decision.incidentId,
      reason: error instanceof Error ? error.name : "UNKNOWN",
    });
    result = null;
  }

  let reason: DlqHandledReason;
  const hasChanged = (changedClaim as boolean | null) !== null;
  if (hasChanged) {
    // 이번 호출이 사건을 바꿨습니다. 키를 다른 처리기가 먼저 남겼어도(드묾) 실제로 바꾼 결과를 알립니다.
    reason = result?.kind === "NO_CHANGE" ? "CALL_HELD" : "ESCALATED_119";
  } else {
    // 접수 함수가 사건을 바꾸지 않았거나, 결과를 알리지 않는 접수 함수(시험의 가짜)입니다.
    // 접수(성공·실패 모두 사건은 `ESCALATED_119`)나 1단계의 보류(점수 불일치·하루 상한)는 이번 호출이 사건을 바꾼 것입니다.
    const isChanged = result !== null && (result.kind !== "NO_CHANGE" || result.reason === "HELD");
    const claimed = await deps.db.transaction(async (tx) => {
      await recordDlqResult(tx, notificationId, isChanged ? "ADVANCED" : "ALREADY_ADVANCED");
      return claimKey(tx, message);
    });
    if (!claimed) {
      return { kind: "DUPLICATE" };
    }
    reason = !isChanged ? "ALREADY_ADVANCED" : result?.kind === "NO_CHANGE" ? "CALL_HELD" : "ESCALATED_119";
  }
  deps.logger.info(
    decision.path === "LATE_HOLD_ALERTS"
      ? "DLQ: 보류 끝 재확인 뒤 보류 알림과 \"[위험 지속]\" 알림이 모두 실패해 119 접수 공통 함수를 부름"
      : "DLQ: 2차 담당자 발송 실패로 119 접수 공통 함수를 부름",
    {
      traceId: message.traceId,
      incidentId: decision.incidentId,
      result: result === null ? "CALL_ERROR" : result.kind === "NO_CHANGE" ? result.reason : result.kind,
    },
  );
  return { kind: "HANDLED", reason };
}

/** 타이머를 다시 실행하지 못함: 키를 남기고 알린 뒤 주기 점검에 맡깁니다. DB를 쓸 수 없으면 던져 DLQ에 남깁니다. */
async function giveUpTimer(deps: DlqProcessorDeps, message: QueueMessage): Promise<DlqOutcome> {
  const claimed = await deps.db.transaction((tx) => claimKey(tx, message));
  return claimed ? { kind: "HANDLED", reason: "TIMER_RETRY_FAILED" } : { kind: "DUPLICATE" };
}

/**
 * 타이머: 긴급 큐에 다시 넣지 않고 같은 타이머 처리 함수(`runEscalationPhase`)를 1번 실행합니다(#522, 명세 03 F-ESC-04 `[팀장 결정 12/1]`, 부록 B 31·71번).
 * 긴급 워커가 멈춰 DLQ로 온 경우에도 사건이 넘어갑니다. 키와 실행을 한 트랜잭션에 넣어, 처리기 2대가 함께 받아도 한 번만 실행합니다.
 * 실행이 실패하거나 처리기가 없는 다음 동작이면 다시 실행하지 않고 알린 뒤 주기 점검(#107)에 맡깁니다.
 * 같은 타이머가 다시 DLQ에 보이면(처리 키가 이미 있음: 처리기 2대가 함께 받음, 지우기 실패, SQS 중복 전달) 다시 실행하지 않고, 먼저 처리한 쪽이 이미 알렸으므로 알리지 않고 지웁니다.
 * 타이머를 긴급 큐에 다시 넣지 않으므로, 이 메시지가 긴급 워커를 거쳐 DLQ로 다시 오는 길은 없습니다.
 * 실행이 실패하면 사건 변경은 모두 되돌아가므로 사건은 마감 시각 그대로 주기 점검이 이어 갑니다(119로 바로 넘기지 않음, 부록 B 71번).
 */
async function handleTimer(deps: DlqProcessorDeps, message: Extract<QueueMessage, { type: "ESCALATION_TIMER" }>): Promise<DlqOutcome> {
  if (await isClaimed(deps.db, message)) {
    return { kind: "DUPLICATE" };
  }
  const { registry } = deps;
  if (!registry || message.incidentId === null) {
    return giveUpTimer(deps, message);
  }
  const { step, phase, dueAt } = message.payload;
  const fields = { traceId: message.traceId, incidentId: message.incidentId, step, phase };
  let run: { kind: "DUPLICATE" } | { kind: "RAN"; result: EscalationRunResult };
  try {
    run = await deps.outbox.transaction(async (ctx) => {
      if (!(await claimKey(ctx.tx, message))) {
        return { kind: "DUPLICATE" as const };
      }
      return { kind: "RAN" as const, result: await runEscalationPhase(ctx, registry, { incidentId: message.incidentId!, timer: { step, phase, dueAt: new Date(dueAt) } }) };
    });
  } catch (error) {
    deps.logger.error("DLQ: 타이머 처리 함수가 실패해 주기 점검에 맡김", { ...fields, reason: error instanceof Error ? error.name : "UNKNOWN" });
    return giveUpTimer(deps, message);
  }
  if (run.kind === "DUPLICATE") {
    return { kind: "DUPLICATE" };
  }
  const { result } = run;
  if (result.kind === "UNHANDLED") {
    // DLQ 처리기에서 실행하지 않는 다음 동작입니다. 사건은 바꾸지 않았고 키만 남았습니다.
    deps.logger.warn("DLQ: 이 처리기에서 실행하지 않는 다음 동작의 타이머라 주기 점검에 맡김", fields);
    return { kind: "HANDLED", reason: "TIMER_RETRY_FAILED" };
  }
  if (result.kind !== "ADVANCED") {
    // 지난 타이머, 이미 조치·다음 단계로 넘어간 사건 등. 키는 남깁니다.
    deps.logger.info("DLQ: 타이머를 실행했지만 바꿀 것이 없어 버림", { ...fields, reason: result.reason });
    return { kind: "HANDLED", reason: "ALREADY_ADVANCED" };
  }
  if (result.afterCommit) {
    // 이미 커밋됐으므로 실패해도 사건은 넘어간 상태입니다. 놓친 일은 사건의 다음 동작과 마감을 보고 주기 점검이 이어 갑니다.
    try {
      await result.afterCommit();
    } catch (error) {
      deps.logger.error("DLQ: 타이머 처리 뒤의 후속 작업 실패", { ...fields, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  }
  deps.logger.info("DLQ: 타이머 처리 함수를 실행해 사건을 넘김", fields);
  return { kind: "HANDLED", reason: "TIMER_RERUN" };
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
      outcome = await handleTimer(deps, message);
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
      // 같은 메시지는 처리기 2대가 받아도 한 번만 알립니다. 타이머를 다시 실행하지 못한 경우는 구분 값을 따로 둡니다.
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
export function startDlqConsumer(deps: DlqProcessorDeps & { sqs: Pick<SqsGateway, "delete" | "receive">; errorDelayMs?: number }): DlqConsumer {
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
