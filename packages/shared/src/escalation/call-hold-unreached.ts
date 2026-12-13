import { and, eq, gt, inArray } from "drizzle-orm";
import { incidentEvents, notifications } from "../db/schema/index.js";
import type { DbExecutor } from "../queue/outbox.js";
import { CALL_HOLD_ALERT_NOTIFICATIONS_KEY } from "./call-gate.js";

// 119 보류 중 담당자 전원에게 알림이 닿지 않았는지의 판정 (명세 03 F-ESC-03, 부록 B 306·307번, #546·#556).
// DLQ 처리기(`dlq.ts`, 306번: 보류 마감을 앞당김)와 재확인 처리기(`recheck-handlers.ts`, 307번: 조건 미달이어도 119)가 같은 판정을 씁니다.
// #546이 `dlq.ts`에 둔 판정을 두 곳에서 부를 수 있게 이 파일로 옮겼고, 판정 내용은 바꾸지 않았습니다.

/**
 * 사건 이력 `RECHECK`의 `detail`에 "[위험 지속] 확인 필요" 동시 알림(#343)의 알림 행 ID를 적는 키(#106, #343 보강 댓글의 추천값).
 * 알림 행의 종류(`INCIDENT_STEP`·`step` 2)가 2차 단계 알림과 같아, DLQ 처리기가 이 알림의 발송 실패를 가를 때 씁니다
 * (대상자 전원에게 실패했을 때만 119, F-ESC-04 표). `recheck-handlers.ts`가 다시 내보냅니다(그 파일과 이 파일이 서로 부르지 않게 여기에 둠).
 */
export const NOT_ELIGIBLE_ALERT_NOTIFICATIONS_KEY = "notEligibleAlertNotificationIds";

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
  const later = rechecks.flatMap((row) => {
    const ids = (row.detail as Record<string, unknown> | null)?.[NOT_ELIGIBLE_ALERT_NOTIFICATIONS_KEY];
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  });
  return [...new Set([...current.alertIds, ...later])];
}

/**
 * 119 보류에 들어간 뒤 보낸 알림(`alertsSinceHoldOf`)이 담당자 전원에게 모두 실패(`FAILED`)했으면 그 알림 행 ID를, 아니면 `null`을 돌려줍니다
 * (#546의 "모두 실패" 판정, 부록 B 306번). 보류를 거치지 않았거나, 보류 알림 ID가 없거나(배포 전 보류), 보낸 알림이 없거나,
 * 하나라도 받았거나 아직 발송 중(`QUEUED`, 재시도 중)이면 `null`입니다. 판정은 부르는 때의 알림 상태로 합니다.
 */
export async function failedAlertsSinceHoldOf(tx: DbExecutor, incidentId: string, holds?: CallHoldRecord[]): Promise<string[] | null> {
  const sent = await alertsSinceHoldOf(tx, incidentId, holds ?? (await callHoldsOf(tx, incidentId)));
  if (sent === null || sent.length === 0) {
    return null;
  }
  const states = await tx.select({ status: notifications.status }).from(notifications).where(inArray(notifications.id, sent));
  if (states.length === 0 || states.some((row) => row.status !== "FAILED")) {
    return null;
  }
  return sent;
}
