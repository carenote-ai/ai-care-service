import { and, eq, gt, inArray } from "drizzle-orm";
import { incidentEvents, incidents, notifications } from "../db/schema/index.js";
import type { DbExecutor } from "../queue/outbox.js";
import { CALL_HOLD_ALERT_NOTIFICATIONS_KEY } from "./call-gate.js";

// 119 보류 중 담당자 전원에게 알림이 닿지 않았는지의 판정 (명세 03 F-ESC-03, 부록 B 306·307번, #546·#556).
// DLQ 처리기(`dlq.ts`, 306번: 보류 마감을 앞당김)와 재확인 처리기(`recheck-handlers.ts`, 307번: 조건 미달이어도 119)가 같은 판정을 씁니다.
// #546이 `dlq.ts`에 둔 판정을 두 곳에서 부를 수 있게 이 파일로 옮겼고, 판정 내용은 바꾸지 않았습니다.
// 보류를 거친 사건의 늦은 발송 실패(부록 B 309·311번, #566)를 DLQ 처리기가 가를 때 쓰는 이력 읽기도 여기에 둡니다.
// 보류를 거치지 않은 사건의 재확인 조건 미달에서 앞선 "[위험 지속]" 알림이 모두 실패했는지(부록 B 316번, #594)도 같은 "모두 실패" 판정(`failedOf`)을 씁니다.

/**
 * 사건 이력 `RECHECK`의 `detail`에 "[위험 지속] 확인 필요" 동시 알림(#343)의 알림 행 ID를 적는 키(#106, #343 보강 댓글의 추천값).
 * 알림 행의 종류(`INCIDENT_STEP`·`step` 2)가 2차 단계 알림과 같아, DLQ 처리기가 이 알림의 발송 실패를 가를 때 씁니다
 * (대상자 전원에게 실패했을 때만 119, F-ESC-04 표). `recheck-handlers.ts`가 다시 내보냅니다(그 파일과 이 파일이 서로 부르지 않게 여기에 둠).
 */
export const NOT_ELIGIBLE_ALERT_NOTIFICATIONS_KEY = "notEligibleAlertNotificationIds";

/**
 * 사건 이력 `RECHECK`의 `detail`에 119 보류 중 담당자 전원 미도달로 조건 미달이어도 119로 넘겼음을 적는 키(부록 B 307·310번, #556).
 * `recheck-handlers.ts`가 다시 내보냅니다(311번 판정이 이 키를 읽어, 두 파일이 서로 부르지 않게 여기에 둠).
 */
export const CALL_HOLD_UNREACHED_KEY = "isCallHoldUnreached";

/**
 * 사건 이력 `RECHECK`의 `detail`에 119 보류를 거치지 않은 사건에서 앞서 보낸 "[위험 지속]" 알림이 모두 실패해 조건 미달이어도 119로 넘겼음
 * (또는 감지 24시간이 넘어 119 대신 F-ESC-08 4번 알림을 보냈음)을 적는 키(부록 B 316번, #594). 307번의 `CALL_HOLD_UNREACHED_KEY`와 가립니다.
 */
export const DANGER_ALERTS_UNREACHED_KEY = "isDangerAlertsUnreached";

/** 사건 이력 `RECHECK` 줄들의 `detail`에서 "[위험 지속]" 알림 행 ID를 모읍니다(겹치면 한 번). */
function notEligibleAlertIdsOf(rows: { detail: unknown }[]): string[] {
  return [
    ...new Set(
      rows.flatMap((row) => {
        const ids = (row.detail as Record<string, unknown> | null)?.[NOT_ELIGIBLE_ALERT_NOTIFICATIONS_KEY];
        return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
      }),
    ),
  ];
}

/**
 * 알림 행 `ids`가 모두 실패(`FAILED`)했으면 그 ID를, 아니면 `null`을 돌려줍니다(#546의 "모두 실패" 판정, 부록 B 306·307·316번).
 * 보낸 알림이 없거나, 하나라도 받았거나 아직 발송 중(`QUEUED`, 재시도 중)이면 `null`입니다. 판정은 부르는 때의 알림 상태로 합니다.
 */
async function failedOf(tx: DbExecutor, ids: string[]): Promise<string[] | null> {
  if (ids.length === 0) {
    return null;
  }
  const states = await tx.select({ status: notifications.status }).from(notifications).where(inArray(notifications.id, ids));
  if (states.length === 0 || states.some((row) => row.status !== "FAILED")) {
    return null;
  }
  return ids;
}

/**
 * 보류 끝의 재확인을 시작한 사건 이력(`STEP_CHANGED`, `CALL_HOLD` → `RECHECK`)의 사유. `CALL_HOLD` 처리기(`recheck-handlers.ts`)가 남깁니다.
 * DLQ 처리기가 "보류가 끝나기 전(보류 끝의 재확인을 시작하기 전)에 만든 일반 2차 알림"을 가를 때 이 이력의 시각을 씁니다(부록 B 309번, #566).
 */
export const CALL_HOLD_END_REASON = "CALL_HOLD_TIMEOUT";

export interface CallHoldRecord {
  occurredAt: Date;
  /** 그 보류의 보류 알림 행 ID. #546 배포 전에 들어간 보류는 이력에 없어 `null` */
  alertIds: string[] | null;
}

/** 이 사건의 119 보류 이력(사건 이력 `CALL_HOLD`). 보류에 다시 들어가면 여러 줄일 수 있습니다(부록 B 305번). 오래된 것부터. */
export async function callHoldsOf(tx: DbExecutor, incidentId: string): Promise<CallHoldRecord[]> {
  const rows = await tx
    .select({ detail: incidentEvents.detail, occurredAt: incidentEvents.occurredAt })
    .from(incidentEvents)
    .where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, "CALL_HOLD")));
  return rows
    .map((row) => {
      const ids = (row.detail as Record<string, unknown> | null)?.[CALL_HOLD_ALERT_NOTIFICATIONS_KEY];
      return { occurredAt: row.occurredAt, alertIds: Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : null };
    })
    .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
}

/**
 * 지금 보류(가장 최근 `CALL_HOLD` 이력)에 들어간 뒤 이 사건에 보낸 알림 행 ID: 보류 알림 + 그 뒤의 "[위험 지속]" 알림(부록 B 306번).
 * 지금 보류의 이력에 보류 알림 ID가 없으면(배포 전 보류) 판정하지 않고 `null`.
 */
async function alertsSinceHoldOf(tx: DbExecutor, incidentId: string, holds: CallHoldRecord[]): Promise<string[] | null> {
  const current = holds.at(-1);
  if (!current || current.alertIds === null) {
    return null;
  }
  const rechecks = await tx
    .select({ detail: incidentEvents.detail })
    .from(incidentEvents)
    .where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, "RECHECK"), gt(incidentEvents.occurredAt, current.occurredAt)));
  return [...new Set([...current.alertIds, ...notEligibleAlertIdsOf(rechecks)])];
}

/**
 * 119 보류에 들어간 뒤 보낸 알림(`alertsSinceHoldOf`)이 담당자 전원에게 모두 실패(`FAILED`)했으면 그 알림 행 ID를, 아니면 `null`을 돌려줍니다
 * (#546의 "모두 실패" 판정, 부록 B 306번). 보류를 거치지 않았거나, 보류 알림 ID가 없거나(배포 전 보류), 보낸 알림이 없거나,
 * 하나라도 받았거나 아직 발송 중(`QUEUED`, 재시도 중)이면 `null`입니다. 판정은 부르는 때의 알림 상태로 합니다.
 */
export async function failedAlertsSinceHoldOf(tx: DbExecutor, incidentId: string, holds?: CallHoldRecord[]): Promise<string[] | null> {
  const sent = await alertsSinceHoldOf(tx, incidentId, holds ?? (await callHoldsOf(tx, incidentId)));
  return sent === null ? null : failedOf(tx, sent);
}

/**
 * 이 사건에 앞서 보낸 "[위험 지속] 확인 필요" 알림(모든 `RECHECK` 이력의 알림 행 ID, 부록 B 277번)이 모두 실패(`FAILED`)했으면 그 ID를, 아니면 `null`을 돌려줍니다
 * (부록 B 316번, #594). "모두 실패" 기준은 277·307번과 같은 `failedOf`입니다(재시도 중이면 아님, 부르는 때의 알림 상태). 앞선 알림이 없으면 `null`(해당 없음)이고,
 * 2차 단계 알림 등 다른 알림의 수신은 보지 않습니다. 보류를 거친 사건인지는 부르는 쪽이 봅니다(316번은 보류를 거치지 않은 사건만).
 */
export async function failedNotEligibleAlertsOf(tx: DbExecutor, incidentId: string): Promise<string[] | null> {
  const rechecks = await tx
    .select({ detail: incidentEvents.detail })
    .from(incidentEvents)
    .where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, "RECHECK")));
  return failedOf(tx, notEligibleAlertIdsOf(rechecks));
}

/**
 * 이 사건의 보류 끝 재확인을 시작한 때: 가장 최근의 보류 끝 이력(`STEP_CHANGED`, 사유 `CALL_HOLD_END_REASON`, `CALL_HOLD` → `RECHECK`)의 시각.
 * 보류가 아직 끝나지 않았거나 보류를 거치지 않았으면 `null`입니다(부록 B 309번, #566).
 * 시각은 처리기 트랜잭션의 DB 시각(`dbNow`)이고, 알림 행의 `created_at`도 DB 시각이라 같은 시계로 비교합니다.
 */
export async function holdEndedAtOf(tx: DbExecutor, incidentId: string): Promise<Date | null> {
  const rows = await tx
    .select({ detail: incidentEvents.detail, occurredAt: incidentEvents.occurredAt })
    .from(incidentEvents)
    .where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, "STEP_CHANGED")));
  let latest: Date | null = null;
  for (const row of rows) {
    const detail = row.detail as Record<string, unknown> | null;
    if (detail?.reason === CALL_HOLD_END_REASON && detail.fromPhase === "CALL_HOLD" && detail.toPhase === "RECHECK" && (latest === null || row.occurredAt > latest)) {
      latest = row.occurredAt;
    }
  }
  return latest;
}

/**
 * 보류 끝 재확인 뒤 늦게 모두 실패한 보류 알림인가(부록 B 311번, #566). DLQ 처리기가 보류 알림의 발송 실패를 `FAILED`로 남긴 뒤 부릅니다.
 * 셋을 모두 만족할 때만 `true`입니다.
 *   (1) 보류가 끝난 뒤: 보류 끝 이력이 있고, 사건이 아직 2단계(`NOTIFYING_2ND`)이며 다음 동작이 없음(조건 미달 판정 뒤 사람을 기다리는 모양).
 *       재확인이 진행 중이면(`RECHECK`) 그 결과(307번)가 정하므로 여기서는 보지 않습니다.
 *   (2) 그 보류 끝 재확인의 결과(보류 끝 이력 뒤의 마지막 판정 `RECHECK` 이력, 판정 불가는 건너뜀)가 "위험 지속인데 자동 신고 조건 미달"이고,
 *       307·310번 예외로 이미 119로 넘긴 결과가 아님.
 *   (3) 이 사건의 보류 알림(모든 `CALL_HOLD` 이력의 알림 행 ID)과 "[위험 지속]" 알림(모든 `RECHECK` 이력의 알림 행 ID, 보류 전에 만든 것 포함)이
 *       모두 `FAILED`. 306번과 같은 "모두 실패" 기준이라 재시도 중(`QUEUED`)이면 아니고, 그 알림의 마지막 실패가 다시 판정합니다.
 * 보류 알림 ID가 없는 보류(#546 배포 전)가 있으면 모두 실패했는지 알 수 없어 `false`입니다(지금 규칙 그대로).
 * 307번(재확인 처리 때 보류 뒤의 알림만 봄)과 판정 시점·대상 알림이 달라 합치지 않습니다(311번).
 */
export async function isLateHoldAlertsUnreached(
  tx: DbExecutor,
  input: { incident: Pick<typeof incidents.$inferSelect, "id" | "status" | "timerPhase">; holds: CallHoldRecord[] },
): Promise<boolean> {
  const { incident, holds } = input;
  if (incident.status !== "NOTIFYING_2ND" || incident.timerPhase !== null || holds.length === 0 || holds.some((hold) => hold.alertIds === null)) {
    return false;
  }
  const holdAlertIds = holds.flatMap((hold) => hold.alertIds ?? []);
  const holdEndedAt = await holdEndedAtOf(tx, incident.id);
  if (holdEndedAt === null || holdAlertIds.length === 0) {
    return false;
  }
  const rechecks = await tx
    .select({ detail: incidentEvents.detail, occurredAt: incidentEvents.occurredAt })
    .from(incidentEvents)
    .where(and(eq(incidentEvents.incidentId, incident.id), eq(incidentEvents.kind, "RECHECK")));
  const decided = rechecks
    .filter((row) => row.occurredAt >= holdEndedAt && (row.detail as Record<string, unknown> | null)?.result !== "UNKNOWN")
    .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
    .at(-1);
  const result = decided?.detail as Record<string, unknown> | null | undefined;
  if (!result || result.result !== "DANGER_PERSISTS" || result.isAutoCallEligible !== false || result[CALL_HOLD_UNREACHED_KEY] === true) {
    return false;
  }
  const ids = [...new Set([...holdAlertIds, ...notEligibleAlertIdsOf(rechecks)])];
  const states = await tx.select({ status: notifications.status }).from(notifications).where(inArray(notifications.id, ids));
  return states.length === ids.length && states.every((row) => row.status === "FAILED");
}
