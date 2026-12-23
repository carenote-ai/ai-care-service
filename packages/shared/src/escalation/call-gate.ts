import type { CallHoldReason, EmergencyCallTrigger } from "@ai-care/contracts";
import { and, eq, sql } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";
import { incidents, recipients } from "../db/schema/index.js";
import type { EmergencyCallGate } from "../emergency-call/report.js";
import { recordIncidentEvent } from "../incident/incident-events.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { INCIDENT_NOTIFICATION_TYPES, renderIncidentNotification } from "../incident/notification-templates.js";
import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import type { DbExecutor, OutboxContext } from "../queue/outbox.js";
import type { NotifyIncidentUpdated } from "../realtime/incident-updated.js";
import { findAlertAssignees } from "./first-step.js";
import type { IncidentRow } from "./phase-registry.js";
import { enqueueEscalationTimer, secondsAfter } from "./timers.js";

// 119 접수 공통 함수의 1단계: 상한 확인 (명세 03 F-ESC-03 공통 함수 1단계·상한 목록, 01 4-1 "119 보류", F-DET-03 4번, 이슈 #105 할 일 4·5).
//   - 대상자 하루 상한(`alert.emergency_call_max_per_day`)에 닿았거나 점수 불일치(`MISMATCH`) 사건 → 119 보류(`CALL_HOLD`).
//     둘이 함께 해당하면 보류는 한 번, `call_hold_reason`은 `DAILY_CAP`, 사건 이력 `CALL_HOLD`의 `detail`에 두 사유(G-100).
//     보류는 사건마다 한 번입니다. 보류 끝의 재확인이 위험 지속이면 다시 보류하지 않고 119로 넘깁니다(`call_hold_reason`이 이미 있음).
//   - 시스템 전체 상한(`alert.system_call_window_min` 안에 `alert.system_call_max_count`건) → 미룸(`CAP_DEFERRED`)과 운영 알림.
//     사람에게 가는 알림은 그대로 두고, 다음 주기 점검(#107)이 재확인부터 다시 합니다. **보안 확인 전**의 값입니다.
//   - 점수 불일치의 119 보류는 보안 확인 12/9(#308 S8)로 유지하기로 했습니다(회의1202 42번).
//   - 다만 지금 관리자가 고른 낙상 감지 민감도가 시연용(`sit`·`high`)이면 `MISMATCH`를 보류 사유에 넣지 않습니다(12/15 사용자 결정, 부록 B 339번. `high`는 12/23, #1164).
//     `sit`은 넘어지는 동작 없이 앉은 자세만으로 확정해(338번) 서버 재계산이 늘 기준 미달이고, `high`는 발표에서 119 체인을 끝까지 보여 주는 시연용이기 때문입니다.
//     하루 상한·시스템 상한은 그대로이고, 시연 프로필에서만 크게 둡니다(#1164).
//     묶음은 사건이 생길 때가 아니라 119 직전에 서버에 저장된 값(`fall_sensitivity_settings`)을 읽습니다. 사건의 설정 버전은 기기가 보내는 값이라
//     조작된 기기가 시연 버전인 척해 보류를 피할 수 없게 하려는 것입니다(F-DET-03 4번의 `CONFIG_STALE`과 같은 이유).
// 상한은 자동 신고에만 겁니다. 담당자가 고른 119(`MANUAL`)와 도움 요청(`HELP_REQUEST`, 재확인·조건 없이 바로 보냄)은 막지 않습니다.
// 도움 요청은 상한의 건수에는 셉니다(명세 F-DET-05 "도움 요청에도 셉니다").

/** 상한으로 막는 자동 신고 */
const GATED_TRIGGERS: readonly EmergencyCallTrigger[] = ["NO_RESPONSE", "PUSH_FAILED", "UNOBSERVED"];
/** 상한의 건수에 넣는 신고. 담당자 요청(`MANUAL`)은 사람이 고른 신고라 세지 않습니다. */
const COUNTED_TRIGGERS: readonly EmergencyCallTrigger[] = ["NO_RESPONSE", "PUSH_FAILED", "UNOBSERVED", "HELP_REQUEST"];

/** 상한 계산을 한 줄로 세우는 잠금 키. 두 사건이 동시에 "아직 5건"으로 보고 함께 넘는 일을 막습니다. */
const CAP_LOCK_KEY = "emergency_call_cap";

export type CallCapConfig = Pick<
  DetectionConfig["alert"],
  "emergency_call_max_per_day" | "call_hold_wait_min" | "call_hold_unreached_wait_sec" | "system_call_window_min" | "system_call_max_count"
>;

export interface CallCapGateDeps {
  alert: CallCapConfig;
  logger: Logger;
  /** 운영 알림(#80). 커밋한 뒤에 보냅니다. */
  sendOpsAlert: SendOpsAlert;
  notifyIncidentUpdated?: NotifyIncidentUpdated;
}

const inList = (values: readonly string[]) =>
  sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  );

/** 그 대상자의 오늘(한국 시간 날짜) 자동 신고 수 */
export async function countRecipientCallsToday(db: DbExecutor, recipientId: string, now: Date): Promise<number> {
  const result = await db.execute<{ n: string | number }>(sql`
    SELECT count(*) AS n
    FROM emergency_calls ec
    JOIN incidents i ON i.id = ec.incident_id
    WHERE i.recipient_id = ${recipientId}
      AND ec.trigger IN (${inList(COUNTED_TRIGGERS)})
      AND ec.created_at >= (date_trunc('day', ${now.toISOString()}::timestamptz AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul')`);
  return Number(result.rows[0]?.n ?? 0);
}

/** 시스템 전체에서 최근 `windowMin`분 안의 자동 신고 수 */
export async function countSystemCallsInWindow(db: DbExecutor, now: Date, windowMin: number): Promise<number> {
  const result = await db.execute<{ n: string | number }>(sql`
    SELECT count(*) AS n
    FROM emergency_calls
    WHERE trigger IN (${inList(COUNTED_TRIGGERS)})
      AND created_at > ${now.toISOString()}::timestamptz - make_interval(mins => ${windowMin})`);
  return Number(result.rows[0]?.n ?? 0);
}

/**
 * 사건 이력 `CALL_HOLD`의 `detail`에 이 보류의 1·2차 동시 알림(119 보류 알림) 행 ID 목록을 적는 키(#546, 부록 B 305번).
 * 보류 알림의 종류(`INCIDENT_STEP`·`step` 2·`ASSIGNEE`)는 일반 2차 알림과 같아, DLQ 처리기가 보류 알림의 발송 실패를 가를 때 이 목록을 봅니다
 * (보류 중이든 끝난 뒤든 119로 넘기지 않음, 담당자 전원 실패면 재확인을 앞당김). "[위험 지속]" 알림의 `notEligibleAlertNotificationIds`와 같은 방법입니다.
 */
export const CALL_HOLD_ALERT_NOTIFICATIONS_KEY = "holdAlertNotificationIds";

/**
 * 119 보류의 재확인을 `alert.call_hold_unreached_wait_sec` 뒤로 둔 사유(사건 이력 `STEP_CHANGED`의 `reason`, 운영 알림의 사유).
 * 보류 중 담당자 전원에게 닿지 않아 앞당긴 경우(DLQ 처리기, 부록 B 306번)와 보류 알림을 보낼 담당자가 없는 경우(이 파일, 310번)가 같은 값을 씁니다.
 */
export const CALL_HOLD_UNREACHED_REASON = "CALL_HOLD_UNREACHED";

/**
 * 사건을 만든 기록의 `MISMATCH` 사유(그 기록의 `DEVICE_EVENT_MISMATCH` 감사 로그 `detail.reasons`). 없으면 null.
 * 사건 이력 `CALL_HOLD`의 `detail.mismatchReasons`에 그대로 싣습니다. 설정 버전이 서버 현재 버전과 달랐으면 `CONFIG_STALE`이 들어 있어
 * 운영팀이 설정 배포 문제와 조작 의심을 구분합니다(보안 확인 12/9 #308 S8 덧붙임, 명세 03 F-DET-03 4번, 부록 B 337번, #406).
 * 보류 사유(`call_hold_reason`, contracts `CallHoldReason`)와 보류 동작은 바꾸지 않습니다.
 */
export async function findMismatchReasons(db: DbExecutor, incident: Pick<IncidentRow, "id" | "sourceEventId">): Promise<string[] | null> {
  const result = await db.execute<{ reasons: unknown }>(sql`
    SELECT detail->'reasons' AS reasons
    FROM audit_logs
    WHERE action = 'DEVICE_EVENT_MISMATCH' AND detail->>'incidentId' = ${incident.id}
    ORDER BY (detail->>'eventId' = ${incident.sourceEventId}) DESC, occurred_at, id
    LIMIT 1`);
  const reasons = result.rows[0]?.reasons;
  return Array.isArray(reasons) && reasons.every((r) => typeof r === "string") ? (reasons as string[]) : null;
}

/** 앉아도 감지하는 시연 묶음(contracts `FallSensitivityPreset`의 `sit`). 처음 값이 될 수 없어 줄이 없으면 시연이 아닙니다. */
const SIT_FALL_SENSITIVITY_PRESET = "sit";
/**
 * 119 체인을 끝까지 보여 주는 시연용 묶음. `sit`(부록 B 339번)과 `high`(12/23 사용자 결정 "'높음'은 시연용", #1164)입니다.
 * 이 묶음이면 점수 불일치(`MISMATCH`)의 119 보류와 낙상 의심 점수 조건을 보지 않습니다.
 */
const DEMO_CHAIN_FALL_SENSITIVITY_PRESETS: readonly string[] = ["sit", "high"];

async function storedFallSensitivity(db: DbExecutor): Promise<string | undefined> {
  const result = await db.execute<{ preset: string }>(sql`SELECT preset FROM fall_sensitivity_settings LIMIT 1`);
  return result.rows[0]?.preset;
}

/**
 * 지금 관리자가 고른 낙상 감지 민감도가 시연용(`sit`·`high`)인지. 줄이 없으면 처음 값(`normal`)이라 아닙니다(부록 B 327·339번, #1164).
 * 119 보류(`MISMATCH`)와 자동 신고의 점수 조건에 씁니다.
 */
export async function isDemoFallSensitivity(db: DbExecutor): Promise<boolean> {
  const preset = await storedFallSensitivity(db);
  return preset !== undefined && DEMO_CHAIN_FALL_SENSITIVITY_PRESETS.includes(preset);
}

/** 지금 민감도가 앉아도 감지하는 시연(`sit`)인지. 재확인에서 앉음도 위험 지속으로 보는 판정(부록 B 340번)에만 씁니다. `high`는 아닙니다. */
export async function isSitFallSensitivity(db: DbExecutor): Promise<boolean> {
  return (await storedFallSensitivity(db)) === SIT_FALL_SENSITIVITY_PRESET;
}

/**
 * 119 보류에 들어감(할 일 5). 바뀐 행이 없으면 null.
 * 보류 알림을 보낼 1·2차 담당자가 0명이면 "닿지 않음"으로 보고 마감을 처음부터 `alert.call_hold_unreached_wait_sec` 뒤로 둡니다(부록 B 310번, #566).
 * 실패할 알림이 없어 DLQ 처리기의 전원 실패 판정(306번)이 일어나지 않으므로, 60초는 보류에 들어간 때부터 셉니다([제안]).
 * 그 사유는 사건 이력 `STEP_CHANGED`와 운영 알림에 306번과 같은 값(`CALL_HOLD_UNREACHED`)으로 남깁니다.
 */
async function enterCallHold(
  ctx: OutboxContext,
  deps: CallCapGateDeps,
  input: { incident: IncidentRow; reasons: CallHoldReason[]; trigger: EmergencyCallTrigger; now: Date },
): Promise<(() => Promise<void>) | null> {
  const { incident, reasons, now } = input;
  const reason = reasons[0]!;
  const { first, second } = await findAlertAssignees(ctx.tx, incident.recipientId);
  const alertUserIds = [...new Set([first, second].filter((u): u is string => u !== null))];
  const isUnreached = alertUserIds.length === 0;
  const waitSec = isUnreached ? deps.alert.call_hold_unreached_wait_sec : deps.alert.call_hold_wait_min * 60;
  const dueAt = secondsAfter(now, waitSec);
  const changed = await ctx.tx
    .update(incidents)
    .set({ callHoldReason: reason, timerPhase: "CALL_HOLD", timerDueAt: dueAt })
    .where(and(eq(incidents.id, incident.id), eq(incidents.status, "NOTIFYING_2ND")))
    .returning({ id: incidents.id });
  if (changed.length === 0) {
    return null;
  }
  // 1·2차 동시 긴급 알림: `INCIDENT_STEP`, `step` 2, 도착 화면 `ST-020`(G-59, 부록 B 193번). 문구는 #102의 119 보류 템플릿.
  const [recipient] = await ctx.tx.select({ name: recipients.name }).from(recipients).where(eq(recipients.id, incident.recipientId)).limit(1);
  const text = renderIncidentNotification("HOLD_119", { recipientName: recipient?.name ?? "", holdWaitMin: deps.alert.call_hold_wait_min });
  const holdAlertIds: string[] = [];
  for (const userId of alertUserIds) {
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
  // 점수 불일치 보류는 그 사유(`CONFIG_STALE` 포함)를 함께 적습니다(#406). 찾지 못하면 null입니다.
  const mismatchDetail = reasons.includes("MISMATCH") ? { mismatchReasons: await findMismatchReasons(ctx.tx, incident) } : {};
  // 보류 알림 행 ID를 이력에 남겨 DLQ 처리기가 이 알림의 발송 실패를 가르게 합니다(#546). 알림을 만든 뒤에 적습니다.
  await recordIncidentEvent(ctx.tx, {
    incidentId: incident.id,
    kind: "CALL_HOLD",
    detail: { reason, reasons, ...mismatchDetail, trigger: input.trigger, waitMin: deps.alert.call_hold_wait_min, [CALL_HOLD_ALERT_NOTIFICATIONS_KEY]: holdAlertIds },
    occurredAt: now,
  });
  if (isUnreached) {
    // DLQ 처리기가 전원 실패로 앞당길 때(306번)와 같은 모양의 이력입니다. 보낸 알림이 없어 실패 수는 0입니다.
    await recordIncidentEvent(ctx.tx, {
      incidentId: incident.id,
      kind: "STEP_CHANGED",
      detail: { reason: CALL_HOLD_UNREACHED_REASON, step: 2, fromPhase: "CALL_HOLD", toPhase: "CALL_HOLD", waitSec, failedNotificationCount: 0 },
      occurredAt: now,
    });
  }
  await enqueueEscalationTimer(ctx, { incidentId: incident.id, traceId: incident.traceId, step: 2, phase: "CALL_HOLD", dueAt, delaySec: waitSec });
  if (isUnreached) {
    deps.logger.warn("119 보류에 들어감, 보류 알림을 보낼 담당자가 없어 재확인을 앞당김", { traceId: incident.traceId, incidentId: incident.id, reason, reasons, waitSec });
  } else {
    deps.logger.info("119 보류에 들어감", { traceId: incident.traceId, incidentId: incident.id, reason, reasons });
  }
  // 운영 알림의 사유는 하나라, 담당자 0명이면 앞당긴 사유를 싣습니다. 보류 사유(점수 불일치·하루 상한)는 사건 이력 `CALL_HOLD`에 그대로 있습니다.
  const opsReason = isUnreached ? CALL_HOLD_UNREACHED_REASON : reason;
  return async () => {
    await deps.sendOpsAlert({ kind: "CALL_HOLD_ENTERED", subjectId: incident.id, messageType: null, stage: 2, reason: opsReason, traceId: incident.traceId });
    await deps.notifyIncidentUpdated?.({ incidentId: incident.id, recipientId: incident.recipientId, status: "NOTIFYING_2ND", step: 2, isNew: false, updatedAt: now, traceId: incident.traceId });
  };
}

/** 시스템 전체 상한으로 미룸(할 일 4). 마감은 지금이라 다음 주기 점검(#107)이 `CAP_DEFERRED` 처리기로 재확인부터 다시 합니다. */
async function deferByCap(
  ctx: OutboxContext,
  deps: CallCapGateDeps,
  input: { incident: IncidentRow; trigger: EmergencyCallTrigger; now: Date; count: number },
): Promise<(() => Promise<void>) | null> {
  const { incident, now } = input;
  const changed = await ctx.tx
    .update(incidents)
    .set({ timerPhase: "CAP_DEFERRED", timerDueAt: now })
    .where(and(eq(incidents.id, incident.id), eq(incidents.status, "NOTIFYING_2ND")))
    .returning({ id: incidents.id });
  if (changed.length === 0) {
    return null;
  }
  await recordIncidentEvent(ctx.tx, {
    incidentId: incident.id,
    kind: "STEP_CHANGED",
    detail: { reason: "SYSTEM_CALL_CAP", step: 2, fromPhase: incident.timerPhase, toPhase: "CAP_DEFERRED", trigger: input.trigger, recentCallCount: input.count },
    occurredAt: now,
  });
  deps.logger.warn("시스템 전체 상한으로 자동 신고를 미룸", { traceId: incident.traceId, incidentId: incident.id, recentCallCount: input.count });
  return async () => {
    await deps.sendOpsAlert({ kind: "SYSTEM_CAP_DEFERRED", subjectId: incident.id, messageType: null, stage: 2, reason: "SYSTEM_CALL_CAP", traceId: incident.traceId });
  };
}

/** 119 접수 공통 함수(#104)의 `gate` 자리에 끼우는 1단계(상한 확인). */
export function createCallCapGate(deps: CallCapGateDeps): EmergencyCallGate {
  return async (ctx, { incident, trigger, now }) => {
    if (!GATED_TRIGGERS.includes(trigger) || incident.status !== "NOTIFYING_2ND") {
      return { proceed: true };
    }
    await ctx.tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${CAP_LOCK_KEY}))`);

    // 보류는 사건마다 한 번입니다. 하루 상한을 먼저 봅니다(공통 함수 1단계가 먼저 판정, G-100).
    if (incident.callHoldReason === null) {
      const reasons: CallHoldReason[] = [];
      if ((await countRecipientCallsToday(ctx.tx, incident.recipientId, now)) >= deps.alert.emergency_call_max_per_day) {
        reasons.push("DAILY_CAP");
      }
      if (incident.verification === "MISMATCH") {
        if (await isDemoFallSensitivity(ctx.tx)) {
          // 표시(`verification`)·보안 이벤트(`DEVICE_EVENT_MISMATCH`)는 사건을 만들 때 이미 남아 그대로입니다. 보류만 건너뜁니다(339번).
          deps.logger.info("시연 낙상 감지 민감도라 점수 불일치의 119 보류를 건너뜀", { traceId: incident.traceId, incidentId: incident.id, trigger });
        } else {
          reasons.push("MISMATCH");
        }
      }
      if (reasons.length > 0) {
        const afterCommit = await enterCallHold(ctx, deps, { incident, reasons, trigger, now });
        if (afterCommit) {
          return { proceed: false, reason: "CALL_HOLD", afterCommit };
        }
      }
    }

    const recent = await countSystemCallsInWindow(ctx.tx, now, deps.alert.system_call_window_min);
    if (recent >= deps.alert.system_call_max_count) {
      const afterCommit = await deferByCap(ctx, deps, { incident, trigger, now, count: recent });
      if (afterCommit) {
        return { proceed: false, reason: "CAP_DEFERRED", afterCommit };
      }
    }
    return { proceed: true };
  };
}
