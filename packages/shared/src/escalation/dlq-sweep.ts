import type { EmergencyCallTrigger, NotificationStatus } from "@ai-care/contracts";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { notifications } from "../db/schema/index.js";
import type { EmergencyCallRequest, EmergencyCallResult } from "../emergency-call/report.js";
import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import type { DbExecutor, Outbox } from "../queue/outbox.js";
import type { RecheckHandlerDeps } from "./recheck-handlers.js";

// DLQ 처리기 점검의 119 접수 사유 (이슈 #107 할 일 6, G-60 풀스택 결정 2026-12-05).
// 긴급 워커가 모두 멈추면 DLQ 처리기의 주기 점검만 사건을 이어 갑니다. 그 점검으로 119에 가면
// - 그 사건의 1·2차 단계 알림이 하나도 발송되지 않았으면(모두 `QUEUED`·`FAILED`) 접수 사유를 "발송 실패"(`PUSH_FAILED`)로,
// - 하나라도 발송됐으면(`SENT` 이후) 지금처럼 `NO_RESPONSE`로 남기고,
// - "발송 실패"로 넘긴 사건은 운영에 사건마다 한 번 알립니다(`EMERGENCY_CALL_BY_SEND_FAILURE`, 명세 03 F-ESC-09 한계·시험 시나리오 26).
//   `NO_RESPONSE`로 넘긴 사건은 긴급 워커의 119와 같으므로 따로 알리지 않습니다.
// 명세는 "모두 `QUEUED`"라고 적었지만 #106이 발송 실패를 `FAILED`로 남기므로, `FAILED`도 발송되지 않은 것으로 셉니다(PR 본문).
// 긴급 워커가 살아 있을 때 DLQ 처리기 점검이 먼저 사건을 잡아도 같은 규칙입니다. 알림이 하나도 나가지 않았다면 사유는 발송 실패가 맞습니다.
// 재확인 처리기가 처음부터 `PUSH_FAILED`로 넘기는 사건(부록 B 307번 #556, 316번 #594)은 그 사유를 그대로 쓰고, 긴급 워커와 같이 따로 알리지 않습니다.
// 이 규칙은 재확인 처리기가 `NO_RESPONSE`로 넘긴 사건에만 씁니다.

/** 담당자가 알림을 받은 것으로 보는 상태. `QUEUED`·`FAILED`는 발송되지 않은 것입니다. */
const SENT_STATUSES = ["SENT", "DELIVERED", "READ", "ACTED"] as const satisfies readonly NotificationStatus[];

/** 사건의 1·2차 단계 알림이 하나라도 발송됐으면 `NO_RESPONSE`, 아니면 `PUSH_FAILED`. */
export async function chooseSweepTrigger(db: Pick<DbExecutor, "select">, incidentId: string): Promise<Extract<EmergencyCallTrigger, "PUSH_FAILED" | "NO_RESPONSE">> {
  const sent = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(
      and(
        eq(notifications.incidentId, incidentId),
        eq(notifications.type, "INCIDENT_STEP"),
        isNotNull(notifications.step),
        inArray(notifications.status, [...SENT_STATUSES]),
      ),
    )
    .limit(1);
  return sent.length > 0 ? "NO_RESPONSE" : "PUSH_FAILED";
}

export interface DlqSweepEscalationDeps {
  db: Pick<DbExecutor, "select">;
  outbox: Outbox;
  /** 119 접수 공통 함수(#104). 켜져 있지 않으면 `null`이고, 사건은 마감 시각과 다음 점검에 맡깁니다. */
  report119: ((outbox: Outbox, request: EmergencyCallRequest) => Promise<EmergencyCallResult>) | null;
  sendOpsAlert: SendOpsAlert;
  logger: Logger;
}

/** 재확인 처리기(#105)의 `escalateTo119` 자리에 넣는 DLQ 처리기용 함수. */
export function createDlqSweepEscalation(deps: DlqSweepEscalationDeps): RecheckHandlerDeps["escalateTo119"] {
  const { logger } = deps;
  return async (incident, handlerTrigger) => {
    if (!deps.report119) {
      logger.error("DLQ 처리기 점검이 119로 넘기려 했지만 119 접수 함수가 켜져 있지 않아 마감 시각과 주기 점검에 맡김", { traceId: incident.traceId, incidentId: incident.id });
      return;
    }
    const trigger = handlerTrigger === "NO_RESPONSE" ? await chooseSweepTrigger(deps.db, incident.id) : handlerTrigger;
    const result = await deps.report119(deps.outbox, { incidentId: incident.id, trigger });
    logger.info("DLQ 처리기 점검의 119 전환", {
      traceId: incident.traceId,
      incidentId: incident.id,
      trigger,
      result: result.kind === "NO_CHANGE" ? result.reason : result.kind,
    });
    // "발송 실패"로 119에 넘어간 경우만 알립니다. 보류(`HELD`)는 게이트가 `CALL_HOLD_ENTERED`로 따로 알리고, 그 밖의 `NO_CHANGE`는 다른 곳이 이미 처리한 것입니다.
    if (result.kind === "NO_CHANGE" || handlerTrigger !== "NO_RESPONSE" || trigger !== "PUSH_FAILED") {
      return;
    }
    try {
      await deps.sendOpsAlert({
        kind: "EMERGENCY_CALL_BY_SEND_FAILURE",
        subjectId: incident.id,
        messageType: null,
        stage: null,
        reason: trigger,
        // 같은 사건은 처리기 2대가 겹쳐도, 접수를 다시 시도해도 한 번만 알립니다.
        discriminator: "DLQ_SWEEP",
        traceId: incident.traceId,
      });
    } catch (error) {
      logger.error("DLQ 처리기 점검의 운영 알림 실패", { traceId: incident.traceId, incidentId: incident.id, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  };
}
