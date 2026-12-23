import { idempotencyKey, type EmergencyCallTrigger, type RecheckResult } from "@ai-care/contracts";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";
import { devices, incidentDevices, incidentEvents, incidents, notifications, recipients } from "../db/schema/index.js";
import { recordIncidentEvent } from "../incident/incident-events.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { INCIDENT_NOTIFICATION_TYPES, renderIncidentNotification } from "../incident/notification-templates.js";
import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import { createEnvelope } from "../queue/envelope.js";
import type { OutboxContext } from "../queue/outbox.js";
import {
  CALL_HOLD_END_REASON,
  CALL_HOLD_UNREACHED_KEY,
  DANGER_ALERTS_UNREACHED_KEY,
  failedAlertsSinceHoldOf,
  failedNotEligibleAlertsOf,
  NOT_ELIGIBLE_ALERT_NOTIFICATIONS_KEY,
} from "./call-hold-unreached.js";
import { isDemoFallSensitivity, isSitFallSensitivity } from "./call-gate.js";
import { absenceOpsAlert } from "./absence.js";
import { findAlertAssignees, requestFirstStep } from "./first-step.js";
import type { EscalationPhaseRegistry, IncidentRow, PhaseHandlerInput, PhaseHandlerResult } from "./phase-registry.js";
import { mockFallRecheckVerdict } from "./mock-fall.js";
import { beginRecheck, enqueueRecheckTimer, type RecheckRequester, type RecheckVerdict } from "./recheck.js";
import { requestRecoveryNotices } from "./recovery.js";
import { isOverResumeLimit, notifyIncidentNotResumed } from "./resume-rules.js";
import { readTimerDueAt, secondsAfter } from "./timers.js";

// 재확인·119 보류·전체 상한 미룸의 단계별 처리기 (명세 03 F-ESC-03 판정 표·1~5번, F-DET-03 8번, 01 4-1 "119 보류", 이슈 #105 할 일 1~5).
// #103의 단계별 처리기 등록표에 `RECHECK`·`CALL_HOLD`·`CAP_DEFERRED`로 등록합니다(`createRecheckHandlers`).
//
// `RECHECK`(재확인 마감):
//   2단계 사건(`NOTIFYING_2ND`)
//     - 회복 → 119 없음. 조건부 업데이트로 `RECOVERY_PENDING`, `chain_stopped_at`, 다음 동작 `RECOVERY_RENOTICE`(지금 + `alert.recovery_renotice_min`)를 한 번에.
//       재통보와 회복 알림은 #109입니다(타이머 메시지도 처리기와 함께 #109가 넣음).
//     - 판정 불가 → 신고하지 않고 새 요청 번호로 다시 요청(끊긴 기기와 붙은 기기 모두에 `CHECK_STATE`). 좌표 없음이 이어질 때의 "상태를 볼 수 없음"은 #129.
//     - 위험 지속 → 자동 신고 조건(낙상은 의심 점수 ≥ `fall.high_score_threshold`, 누움 사건은 누움 기준을 채운 사실로 대신, 1·2차 모두 조치 없음 = 아직 `NOTIFYING_2ND`)을
//       만족하면 커밋한 뒤 119 접수 공통 함수(#104, 사유 `NO_RESPONSE`)를 부릅니다. 상한·점수 불일치는 그 함수의 1단계(`createCallCapGate`)가 봅니다.
//       처리가 늦어진 사건도 빼지 않습니다("지연된 사건이 아님"은 조건이 아님).
//       조건을 채우지 못하면 119는 보내지 않고, 같은 트랜잭션에 1·2차 동시 긴급 알림(사건당 한 사람에게 한 번)을 넣고 커밋한 뒤 운영 알림을 보냅니다(#298, #343).
//       예외(부록 B 307번, #556): 119 보류를 거쳤고 보류에 들어간 뒤 보낸 알림이 담당자 전원에게 모두 실패했으면(#546의 판정 `failedAlertsSinceHoldOf`)
//       조건을 채우지 못해도 커밋한 뒤 119 접수 공통 함수(사유 `PUSH_FAILED`)를 부르고, 위의 동시 알림과 운영 알림은 보내지 않습니다([제안]).
//       119 보류를 거친 사건의 1·2차 담당자가 지금 0명이어도 같습니다(부록 B 310번, #566).
//       예외(부록 B 316번, #594): 119 보류를 거치지 않은 사건(`CAP_DEFERRED` 등)에서 이 사건에 앞서 보낸 "[위험 지속]" 알림이 모두 실패했으면
//       (`failedNotEligibleAlertsOf`, 277·307번과 같은 "모두 실패" 판정) 조건을 채우지 못해도 119 접수 공통 함수(사유 `PUSH_FAILED`)를 부르고, 동시 알림과 운영 알림은 보내지 않습니다.
//       단, 감지된 지 `alert.resume_limit_hour`를 넘은 사건이면 119 대신 F-ESC-08 4번(1·2차 담당자 `INCIDENT_NOT_RESUMED`, 커밋 뒤 운영 `INCIDENT_STALE_24H`, 사건마다 한 번)입니다.
//       누가 받았거나 아직 발송 중이면 위의 조건 미달 처리 그대로입니다. 판정은 모두 사건 행을 잠근 뒤의 알림 상태로 합니다.
//   늦게 도착한 기록의 사건(`NOTIFYING_1ST`, 단계 없음, #100)
//     - 회복(앉거나 서 있음) → 체인 없이 `DISMISSED`(종료 수단 `SCREEN_ONLY`, 조치한 사람 없음).
//     - 그 밖(누움, 좌표 없음 포함) → 그 사건에 1차 단계 알림·확인 타이머·보호자 알림을 넣어 1차부터 시작.
// `CALL_HOLD`(119 보류 끝, 5분): 아직 조치가 없으면 재확인을 한 번 더 합니다. 그 결과가 위험 지속이면 공통 함수가 다시 보류하지 않고 119로 넘깁니다.
// `CAP_DEFERRED`(전체 상한으로 미룸): 다음 주기 점검(#107)이 부르면 재확인부터 다시 합니다.
// 판정에 기기 시각을 쓰지 않습니다(받은 시각은 서버 시각).
// 관리자 모의 낙상 사건(`mock_fall_scenario`가 있음, F-ADM-05 6번)은 좌표 대신 각본 값으로 판정합니다(`judge`). 판정 뒤의 처리는 같습니다.

export interface RecheckHandlerDeps {
  config: {
    alert: Pick<DetectionConfig["alert"], "recheck_sec" | "recovery_renotice_min" | "read_timeout_sec" | "resume_limit_hour">;
    fall: Pick<DetectionConfig["fall"], "high_score_threshold">;
  };
  logger: Logger;
  requester: RecheckRequester;
  /**
   * 위험 지속인데 자동 신고 조건을 채우지 못한 사건을 운영에 알립니다(#298, 종류 `AUTO_CALL_NOT_ELIGIBLE`).
   * 커밋한 뒤 부르고, 같은 사건은 중복 방지 키로 한 번만 갑니다. 1·2차 담당자에게는 이것과 별도로 같은 트랜잭션에서 동시 긴급 알림을 요청합니다
   * (명세 03 F-ESC-03 4번, 부록 B 277번, #343).
   */
  sendOpsAlert: SendOpsAlert;
  /**
   * 위험 지속일 때 커밋한 뒤 부르는 119 접수 공통 함수(#104). 1단계(상한 확인)는 공통 함수의 게이트가 봅니다.
   * 접수 사유는 자동 신고 조건을 채운 경우 `NO_RESPONSE`, 119 보류 중 담당자 전원에게 알림이 닿지 않은 예외(부록 B 307번, #556)와
   * 보류를 거치지 않은 사건에서 앞선 "[위험 지속]" 알림이 모두 실패한 예외(부록 B 316번, #594)는 `PUSH_FAILED`([제안])입니다.
   * 던지지 않게 감싸서 부릅니다. 접수되지 않은 채 멈추면 사건의 다음 동작(`RECHECK`)과 마감을 보고 주기 점검(#107)이 재확인부터 다시 합니다.
   */
  escalateTo119: (incident: { id: string; traceId: string }, trigger: Extract<EmergencyCallTrigger, "NO_RESPONSE" | "PUSH_FAILED">) => Promise<void>;
}

/**
 * 자동 신고 조건 가운데 사건 종류에 따른 것(할 일 3). 도움 요청은 이 경로로 오지 않습니다(재확인 없이 바로 보냄, #170).
 * `isDemoSensitivity`는 119 직전에 서버에 저장된 낙상 감지 민감도가 시연용(`sit`·`high`, #1164)인지입니다. 그러면 낙상 사건의 점수 조건을 보지 않습니다
 * (12/15 사용자 결정, 부록 B 339번, #733). 시연 묶음은 넘어지는 동작 없이 앉은 자세만으로 확정해 점수가 기준에 못 미치기 때문입니다.
 */
export function isAutoCallEligible(
  incident: Pick<IncidentRow, "type" | "score">,
  fall: Pick<DetectionConfig["fall"], "high_score_threshold">,
  options: { isDemoSensitivity?: boolean } = {},
): boolean {
  switch (incident.type) {
    case "FALL":
      return options.isDemoSensitivity === true || (incident.score !== null && incident.score >= fall.high_score_threshold);
    case "LYING_LONG":
      // 누움 사건은 누움 기준을 채운 사실로 의심 점수를 대신합니다(회의1202 51번).
      return true;
    default:
      return false;
  }
}

/** 자동 신고 조건을 채우지 못한 사유 코드(사건 이력과 운영 알림에 싣습니다). */
export function autoCallBlockedReason(incident: Pick<IncidentRow, "type">): string {
  return incident.type === "FALL" ? "SCORE_BELOW_HIGH_THRESHOLD" : "TYPE_NOT_AUTO_CALL";
}

/** 사건 이력 `RECHECK`의 `detail`에서 이 사건의 1·2차 동시 알림(#343)을 받은 사람(사용자 ID)을 적는 키 */
export const NOT_ELIGIBLE_ALERTED_KEY = "notEligibleAlertUserIds";

/** 같은 `RECHECK` 이력의 `detail`에 이 동시 알림의 알림 행 ID를 적는 키(#106). 정의는 `call-hold-unreached.ts`에 있습니다. */
export { NOT_ELIGIBLE_ALERT_NOTIFICATIONS_KEY };

/** 사건 이력 `RECHECK`의 `detail`에 119 보류 중 담당자 전원 미도달로 조건 미달이어도 119로 넘겼음을 적는 키(부록 B 307·310번). 정의는 `call-hold-unreached.ts`에 있습니다. */
export { CALL_HOLD_UNREACHED_KEY };

/** 사건 이력 `RECHECK`의 `detail`에 보류를 거치지 않은 사건의 앞선 "[위험 지속]" 알림 전원 실패를 적는 키(부록 B 316번). 정의는 `call-hold-unreached.ts`에 있습니다. */
export { DANGER_ALERTS_UNREACHED_KEY };

/** 부록 B 316번 시간 한계로 F-ESC-08 4번 알림을 보낸 사건의 운영 알림(`INCIDENT_STALE_24H`) 사유·구분 값. DLQ 처리기의 312·313번 값과 가립니다. */
const RECHECK_DANGER_ALERTS_NOT_RESUMED = "RECHECK_DANGER_ALERTS";

/** 1·2차 담당자를 알림 받을 사람 목록으로 바꿉니다. 빈 자리는 빼고, 같은 사람이 양쪽이면 한 번만 넣습니다(1차가 앞). */
export function uniqueAlertAssignees(assignees: { first: string | null; second: string | null }): string[] {
  return [...new Set([assignees.first, assignees.second].filter((u): u is string => u !== null))];
}

const changeOf = (incident: IncidentRow, now: Date, status: IncidentRow["status"], step: 1 | 2 | null) => ({
  incidentId: incident.id,
  recipientId: incident.recipientId,
  status,
  step,
  updatedAt: now,
  traceId: incident.traceId,
});

export function createRecheckHandlers(deps: RecheckHandlerDeps): EscalationPhaseRegistry {
  const { config, logger, requester } = deps;
  const alert = config.alert;

  /** 재확인 결과를 사건 이력에 남깁니다. ID·코드만 넣습니다. */
  const recordResult = (ctx: OutboxContext, incident: IncidentRow, now: Date, verdict: RecheckVerdict, extra: Record<string, unknown> = {}) =>
    recordIncidentEvent(ctx.tx, {
      incidentId: incident.id,
      kind: "RECHECK",
      detail: { result: verdict.result, reason: verdict.reason, recheckRequestId: incident.recheckRequestId, ...extra },
      occurredAt: now,
    });

  const isSecondStep = (incident: IncidentRow) => incident.status === "NOTIFYING_2ND" && incident.currentStep === 2;

  /**
   * 재확인 판정의 입력. 모의 낙상 사건은 각본 값, 그 밖은 판정 자료(좌표)입니다(F-ESC-03 "모의 낙상 사건", #415).
   * 낙상 사건이고 서버에 저장된 민감도가 시연(`sit`)이면 앉음도 위험 지속으로 봅니다(부록 B 340번). 묶음은 판정하는 때의 서버 저장값입니다(339번과 같음).
   */
  const judge = async (incident: IncidentRow, tx: PhaseHandlerInput["ctx"]["tx"]): Promise<RecheckVerdict> =>
    mockFallRecheckVerdict(incident) ??
    requester.judge({
      incidentId: incident.id,
      recheckRequestId: incident.recheckRequestId,
      isSitDemo: incident.type === "FALL" && (await isSitFallSensitivity(tx)),
    });
  const isLateRecord = (incident: IncidentRow) => incident.status === "NOTIFYING_1ST" && incident.currentStep === null;

  /**
   * 위험 지속인데 자동 신고 조건을 못 채운 사건의 1·2차 동시 긴급 알림(#343, 명세 F-ESC-03 4번, 부록 B 277번).
   * 119 보류 알림(`call-gate.ts`)과 같이 `INCIDENT_STEP`·`step` 2·도착 화면 `ST-020`이고, 문구는 성명 없는 고정 문구입니다.
   * 사건당 한 사람에게 한 번입니다. 같은 사람이 1·2차 양쪽이면 한 번만 보내고(`uniqueAlertAssignees`), 이 사건의 앞선 재확인 이력
   * (`RECHECK`의 `detail.notEligibleAlertUserIds`)에 이미 있는 사람에게는 만들지 않습니다. 알림 행의 종류(`INCIDENT_STEP`·`step` 2)는
   * 2차 단계 알림·119 보류 알림과 같아 행으로는 가를 수 없고, 제목 문구로 가르면 문구를 고칠 때 중복이 생기므로 사건 이력으로 판정합니다.
   * 부르는 쪽이 사건 행을 조건부 업데이트로 잠근 뒤이므로 동시에 두 번 만들지 않습니다.
   * 이번에 보낸 사람의 ID와 만든 알림 행 ID를 돌려줍니다(부르는 쪽이 이력에 남김. 알림 행 ID는 DLQ 처리기가 씀, #106).
   */
  async function notifyAssigneesNotEligible(ctx: OutboxContext, incident: IncidentRow): Promise<{ userIds: string[]; notificationIds: string[] }> {
    const earlier = await ctx.tx
      .select({ detail: incidentEvents.detail })
      .from(incidentEvents)
      .where(and(eq(incidentEvents.incidentId, incident.id), eq(incidentEvents.kind, "RECHECK")));
    const alreadyAlerted = new Set(
      earlier.flatMap((row) => {
        const ids = (row.detail as Record<string, unknown> | null)?.[NOT_ELIGIBLE_ALERTED_KEY];
        return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
      }),
    );
    const text = renderIncidentNotification("DANGER_NOT_ELIGIBLE", { recipientName: "" });
    const type = INCIDENT_NOTIFICATION_TYPES.DANGER_NOT_ELIGIBLE;
    const userIds: string[] = [];
    const notificationIds: string[] = [];
    for (const userId of uniqueAlertAssignees(await findAlertAssignees(ctx.tx, incident.recipientId))) {
      if (alreadyAlerted.has(userId)) {
        continue;
      }
      const { notificationId } = await requestIncidentNotification(ctx, { incidentId: incident.id, userId, type, step: 2, target: "ASSIGNEE", ...text, traceId: incident.traceId });
      userIds.push(userId);
      notificationIds.push(notificationId);
    }
    return { userIds, notificationIds };
  }

  // ---- 2단계 사건 ----

  async function recheckSecondStep({ ctx, incident, now }: PhaseHandlerInput, verdict: RecheckVerdict): Promise<PhaseHandlerResult> {
    const current = incident.recheckRequestId as string;
    const where = and(
      eq(incidents.id, incident.id),
      eq(incidents.status, "NOTIFYING_2ND"),
      eq(incidents.currentStep, 2),
      eq(incidents.timerPhase, "RECHECK"),
      eq(incidents.recheckRequestId, current),
    );
    const fields = { traceId: incident.traceId, incidentId: incident.id, result: verdict.result, reason: verdict.reason };

    if (verdict.result === "RECOVERED") {
      const changed = await ctx.tx
        .update(incidents)
        .set({
          status: "RECOVERY_PENDING",
          recheckResult: "RECOVERED",
          recoveredAt: now,
          chainStoppedAt: now,
          timerPhase: "RECOVERY_RENOTICE",
          timerDueAt: secondsAfter(now, alert.recovery_renotice_min * 60),
        })
        .where(where)
        .returning({ id: incidents.id });
      if (changed.length === 0) {
        return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
      }
      await recordResult(ctx, incident, now, verdict);
      // 회복 통보(F-ESC-05 4번, #109). 2단계이므로 1·2차와 보호자(공유 알림을 켠 경우)에게 한 번 갑니다.
      const notified = await requestRecoveryNotices(ctx, incident);
      logger.info("재확인: 회복, 119 없이 회복 확인 대기로 둠", { ...fields, notified });
      return { kind: "ADVANCED", change: changeOf(incident, now, "RECOVERY_PENDING", 2), afterCommit: () => requester.end({ incidentId: incident.id, traceId: incident.traceId }) };
    }

    if (verdict.result === "UNKNOWN") {
      // 판정 불가: 신고하지 않고 새 좌표를 요청합니다. 이력을 먼저 남겨야 새 타이머의 `seq`가 앞 타이머와 달라집니다.
      await recordResult(ctx, incident, now, verdict);
      const started = await beginRecheck(ctx, { alert, requester }, incident, now, { condition: where, isRetry: true });
      if (!started) {
        throw new Error("재확인을 다시 시작하지 못함");
      }
      logger.info("재확인: 판정 불가, 새 좌표를 요청함", fields);
      return { kind: "ADVANCED", change: changeOf(incident, now, "NOTIFYING_2ND", 2), afterCommit: started.afterCommit };
    }

    // 위험 지속
    // 판정 전에 사건 행을 이 재확인의 조건으로 잠급니다(PR #597 검토, #594 할 일 7). 부르는 쪽(`runEscalationPhase`)도 잠그지만, 이 처리기가 읽는 알림 상태가
    // 같은 행을 잠그는 DLQ 처리기와 차례로 정해지는 것을 여기서도 보장합니다(이미 잡은 잠금이면 그대로). 잠근 뒤 읽는 알림 상태는 먼저 끝난 DLQ 처리의 결과를 봅니다.
    const [locked] = await ctx.tx.select({ id: incidents.id }).from(incidents).where(where).for("update");
    if (!locked) {
      return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
    }
    // 점수 조건을 못 채운 낙상만 민감도를 읽습니다. 기기가 보낸 값이 아니라 서버 저장값으로만 정합니다(부록 B 339번).
    const isEligible =
      isAutoCallEligible(incident, config.fall) ||
      (incident.type === "FALL" && isAutoCallEligible(incident, config.fall, { isDemoSensitivity: await isDemoFallSensitivity(ctx.tx) }));
    const isHeld = incident.callHoldReason !== null;
    // 자동 신고 조건을 못 채웠어도, 119 보류에 들어간 뒤 보낸 알림이 담당자 전원에게 모두 실패했으면 119로 넘깁니다(부록 B 307번, #556).
    // "모두 실패"는 #546의 판정을 그대로 쓰고, 이 재확인 결과를 처리하는 때의 알림 상태로 봅니다(재시도 중이면 아님). 보류를 거치지 않은 사건은 해당하지 않습니다.
    // 1·2차 담당자가 0명인 사건도 "아무에게도 닿지 않음"으로 보고 같은 예외로 넘깁니다(부록 B 310번, #566). 0명인지는 이 재확인 결과를 처리하는 때로 봅니다([제안]).
    const isUnreached =
      !isEligible &&
      isHeld &&
      ((await failedAlertsSinceHoldOf(ctx.tx, incident.id)) !== null || uniqueAlertAssignees(await findAlertAssignees(ctx.tx, incident.recipientId)).length === 0);
    // 보류를 거치지 않은 사건(`CAP_DEFERRED` 등)은 이 사건에 앞서 보낸 "[위험 지속]" 알림이 모두 실패했으면 조건 미달이어도 119로 넘깁니다(부록 B 316번, #594).
    // 보류를 거친 사건은 307·311번이 정하므로 보지 않습니다. 앞선 알림이 없으면 해당 없고, 다른 알림의 수신은 보지 않습니다.
    const isDangerAlertsUnreached = !isEligible && !isHeld && (await failedNotEligibleAlertsOf(ctx.tx, incident.id)) !== null;
    // 감지된 지 `alert.resume_limit_hour`를 넘었으면 119를 부르지 않고 F-ESC-08 4번 알림으로 대신합니다(부록 B 316번 시간 한계, 312·313번과 같은 짜임).
    const isNotResumed = isDangerAlertsUnreached && isOverResumeLimit(incident, now, alert);
    const isCalling119 = isEligible || isUnreached || (isDangerAlertsUnreached && !isNotResumed);
    const safetyDueAt = secondsAfter(now, alert.recheck_sec);
    const changed = await ctx.tx
      .update(incidents)
      .set({
        recheckResult: "DANGER_PERSISTS",
        // 접수 공통 함수가 바로 다음 동작을 바꿉니다(`CALL_RETRY`·`CALL_HOLD`·`CAP_DEFERRED`). 그 전에 멈추면 이 마감에 재확인부터 다시 합니다.
        ...(isCalling119 ? { timerDueAt: safetyDueAt } : { timerPhase: null, timerDueAt: null }),
      })
      .where(where)
      .returning({ id: incidents.id });
    if (changed.length === 0) {
      return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
    }
    // 1·2차 동시 긴급 알림은 사건 변경과 같은 트랜잭션의 아웃박스로 넣고(#343), 보낸 사람을 이 재확인 결과 이력에 남깁니다. 119는 보내지 않습니다.
    // 앞선 이력을 읽어 중복을 거르므로 이번 결과 이력보다 먼저 부릅니다.
    // 119 보류 중 전원 미도달로 119에 넘기는 사건에는 이 알림을 보내지 않습니다(부록 B 307번 [제안]).
    // 앞선 "[위험 지속]" 알림이 모두 실패한 사건(부록 B 316번)에도 이 알림을 새로 보내지 않습니다(119 또는 F-ESC-08 4번 알림으로 대신, [제안]).
    const alerted = isCalling119 || isNotResumed ? { userIds: [], notificationIds: [] } : await notifyAssigneesNotEligible(ctx, incident);
    await recordResult(
      ctx,
      incident,
      now,
      verdict,
      isUnreached
        ? { isAutoCallEligible: false, autoCallBlockedReason: autoCallBlockedReason(incident), [CALL_HOLD_UNREACHED_KEY]: true }
        : isDangerAlertsUnreached
        ? { isAutoCallEligible: false, autoCallBlockedReason: autoCallBlockedReason(incident), [DANGER_ALERTS_UNREACHED_KEY]: true, ...(isNotResumed ? { isNotResumed: true } : {}) }
        : isCalling119
        ? { isAutoCallEligible: true }
        : {
            isAutoCallEligible: false,
            autoCallBlockedReason: autoCallBlockedReason(incident),
            [NOT_ELIGIBLE_ALERTED_KEY]: alerted.userIds,
            [NOT_ELIGIBLE_ALERT_NOTIFICATIONS_KEY]: alerted.notificationIds,
          },
    );
    if (isCalling119) {
      // 119를 부르기 전에 프로세스가 멈추거나 접수 함수가 던지면 SQS가 이 사건을 다시 깨우도록 같은 트랜잭션에 재확인 타이머를 넣습니다(#105 독립 검토 2번).
      // 정상이면 접수 공통 함수가 다음 동작을 바꿔 이 타이머는 지난 타이머로 버려지고, 멈췄으면 `RECHECK_RESTART`로 재확인부터 다시 합니다.
      // 위의 결과 이력을 남긴 뒤에 넣으므로 `seq`가 앞의 재확인 타이머와 다릅니다.
      await enqueueRecheckTimer(ctx, alert, incident, safetyDueAt);
    }
    const end = () => requester.end({ incidentId: incident.id, traceId: incident.traceId });
    if (isNotResumed) {
      // 감지 24시간이 넘은 사건: 119 없이 1·2차 담당자에게 `INCIDENT_NOT_RESUMED`를 사건마다 한 번 보내고, 보냈을 때만 커밋한 뒤 운영에 알립니다(F-ESC-08 4번).
      // 사건 행을 잠근 채 이 사건의 알림이 이미 있는지 보므로 DLQ 처리기의 312·313번 한계와 겹쳐도 한 번입니다. 다음 동작은 위에서 비웠습니다.
      const [already] = await ctx.tx
        .select({ id: notifications.id })
        .from(notifications)
        .where(and(eq(notifications.incidentId, incident.id), eq(notifications.type, "INCIDENT_NOT_RESUMED")))
        .limit(1);
      if (!already) {
        await notifyIncidentNotResumed(ctx, incident);
      }
      logger.warn("재확인: 위험 지속, 자동 신고 조건은 못 채웠고 앞선 \"[위험 지속]\" 알림이 모두 실패했지만 감지 24시간이 넘어 119 대신 잇지 않은 사건으로 알림", {
        ...fields,
        isAlreadyNotified: already !== undefined,
      });
      return {
        kind: "ADVANCED",
        change: changeOf(incident, now, "NOTIFYING_2ND", 2),
        afterCommit: async () => {
          await end();
          if (already) {
            return;
          }
          await deps.sendOpsAlert({
            kind: "INCIDENT_STALE_24H",
            subjectId: incident.id,
            messageType: null,
            stage: 2,
            reason: `NOT_RESUMED_${RECHECK_DANGER_ALERTS_NOT_RESUMED}`,
            discriminator: RECHECK_DANGER_ALERTS_NOT_RESUMED,
            traceId: incident.traceId,
          });
        },
      };
    }
    if (!isCalling119) {
      // 자동 신고 조건(높은 의심 점수)을 채우지 못함: 119를 보내지 않고 사람의 조치를 기다립니다.
      logger.warn("재확인: 위험 지속이지만 자동 신고 조건을 채우지 못해 119를 보내지 않음", { ...fields, score: incident.score, assigneeAlerts: alerted.userIds.length });
      // 이 사건은 다음 동작이 없어 조용히 멈추므로 1·2차에게 위에서 알리고(#343), 커밋한 뒤 운영에도 알립니다(#298).
      // 운영 알림의 내용과 채널은 그대로입니다(사건 번호와 사유 코드만).
      return {
        kind: "ADVANCED",
        change: changeOf(incident, now, "NOTIFYING_2ND", 2),
        afterCommit: async () => {
          await end();
          await deps.sendOpsAlert({
            kind: "AUTO_CALL_NOT_ELIGIBLE",
            subjectId: incident.id,
            messageType: null,
            stage: 2,
            reason: autoCallBlockedReason(incident),
            traceId: incident.traceId,
          });
        },
      };
    }
    if (isUnreached) {
      logger.warn("재확인: 위험 지속, 자동 신고 조건은 못 채웠지만 119 보류 중 담당자 전원에게 알림이 닿지 않아 119 접수 공통 함수로 넘김", { ...fields, score: incident.score });
    } else if (isDangerAlertsUnreached) {
      logger.warn("재확인: 위험 지속, 자동 신고 조건은 못 채웠지만 앞선 \"[위험 지속]\" 알림이 모두 실패해 119 접수 공통 함수로 넘김", { ...fields, score: incident.score });
    } else {
      logger.info("재확인: 위험 지속, 119 접수 공통 함수로 넘김", fields);
    }
    const trigger = isEligible ? "NO_RESPONSE" : "PUSH_FAILED";
    return {
      kind: "ADVANCED",
      change: changeOf(incident, now, "NOTIFYING_2ND", 2),
      afterCommit: async () => {
        await end();
        await deps.escalateTo119({ id: incident.id, traceId: incident.traceId }, trigger);
      },
    };
  }

  // ---- 늦게 도착한 기록 ----

  async function cameraLabelOf(ctx: OutboxContext, incidentId: string): Promise<string> {
    const [row] = await ctx.tx
      .select({ label: devices.label })
      .from(incidentDevices)
      .innerJoin(devices, eq(devices.id, incidentDevices.deviceId))
      .where(eq(incidentDevices.incidentId, incidentId))
      .orderBy(asc(incidentDevices.detectedAt))
      .limit(1);
    return row?.label ?? "감지 카메라";
  }

  async function recheckLateRecord({ ctx, incident, now }: PhaseHandlerInput, verdict: RecheckVerdict): Promise<PhaseHandlerResult> {
    const where = and(eq(incidents.id, incident.id), eq(incidents.status, "NOTIFYING_1ST"), isNull(incidents.currentStep), eq(incidents.timerPhase, "RECHECK"));
    const fields = { traceId: incident.traceId, incidentId: incident.id, result: verdict.result, reason: verdict.reason };
    const end = () => requester.end({ incidentId: incident.id, traceId: incident.traceId });

    if (verdict.result === "RECOVERED") {
      // 앉거나 서 있음: 체인 없이 기록으로 끝냅니다. 조치한 사람이 없으므로 `closed_by`는 비웁니다.
      const changed = await ctx.tx
        .update(incidents)
        .set({ status: "DISMISSED", closeMethod: "SCREEN_ONLY", closedAt: now, closedBy: null, recheckResult: "RECOVERED", chainStoppedAt: now, timerPhase: null, timerDueAt: null })
        .where(where)
        .returning({ id: incidents.id });
      if (changed.length === 0) {
        return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
      }
      await recordResult(ctx, incident, now, verdict, { path: "LATE_RECORD" });
      // 종료 후처리 메시지(F-INC-07). 처리기는 #134입니다(#100의 자동 종료와 같은 방식).
      await ctx.enqueue({
        queue: "EMERGENCY",
        message: createEnvelope({
          type: "INCIDENT_CLOSED",
          idempotencyKey: idempotencyKey.incidentClosed(incident.id),
          traceId: incident.traceId,
          incidentId: incident.id,
          payload: { incidentId: incident.id },
        }),
      });
      logger.info("늦게 도착한 기록의 재확인: 앉거나 서 있어 체인 없이 끝냄", fields);
      return { kind: "ADVANCED", change: changeOf(incident, now, "DISMISSED", null), afterCommit: end };
    }

    // 누움·판정 불가(좌표 없음 포함): 이 사건으로 1차부터 시작합니다(119까지 갈 수 있음).
    const result: RecheckResult = verdict.result;
    const changed = await ctx.tx
      .update(incidents)
      .set({ currentStep: 1, stepEnteredAt: now, timerPhase: "READ", timerDueAt: readTimerDueAt(now, alert), recheckResult: result })
      .where(where)
      .returning({ id: incidents.id });
    if (changed.length === 0) {
      return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
    }
    await recordResult(ctx, incident, now, verdict, { path: "LATE_RECORD" });
    await recordIncidentEvent(ctx.tx, { incidentId: incident.id, kind: "STEP_CHANGED", detail: { reason: "LATE_RECORD_RECHECK", fromPhase: "RECHECK", toStep: 1 }, occurredAt: now });
    const [recipient] = await ctx.tx
      .select({ name: recipients.name, isGuardianAlertEnabled: recipients.isGuardianAlertEnabled })
      .from(recipients)
      .where(eq(recipients.id, incident.recipientId))
      .limit(1);
    const outcome = await requestFirstStep(ctx, { alert, logger }, {
      incidentId: incident.id,
      traceId: incident.traceId,
      recipientId: incident.recipientId,
      recipientName: recipient?.name ?? "",
      isGuardianAlertEnabled: recipient?.isGuardianAlertEnabled ?? false,
      cameraLabel: await cameraLabelOf(ctx, incident.id),
      at: now,
    });
    logger.info("늦게 도착한 기록의 재확인: 1차부터 시작함", { ...fields, step: outcome.step });
    // 1차 부재로 2차 단계로 시작했으면 그 단계로 알립니다(F-RCP-06, #194). 1·2차 모두 부재면 커밋한 뒤 운영에 알립니다.
    const change = outcome.step === 2 ? changeOf(incident, now, "NOTIFYING_2ND", 2) : changeOf(incident, now, "NOTIFYING_1ST", 1);
    const afterCommit = outcome.isAllAbsent
      ? async () => {
          await end();
          await deps.sendOpsAlert(absenceOpsAlert(incident));
        }
      : end;
    return { kind: "ADVANCED", change, afterCommit };
  }

  // ---- 처리기 ----

  async function restart(input: PhaseHandlerInput, reason: string, fromPhase: "RECHECK" | "CALL_HOLD" | "CAP_DEFERRED"): Promise<PhaseHandlerResult> {
    const { ctx, incident, now } = input;
    // 이력을 먼저 남겨 새 재확인 타이머의 `seq`가 앞의 것과 달라지게 합니다.
    await recordIncidentEvent(ctx.tx, { incidentId: incident.id, kind: "STEP_CHANGED", detail: { reason, step: 2, fromPhase, toPhase: "RECHECK" }, occurredAt: now });
    const started = await beginRecheck(ctx, { alert, requester }, incident, now, {
      condition: and(eq(incidents.status, "NOTIFYING_2ND"), eq(incidents.currentStep, 2), eq(incidents.timerPhase, fromPhase)),
      isRetry: false,
    });
    if (!started) {
      throw new Error("재확인을 시작하지 못함");
    }
    logger.info("재확인을 다시 시작함", { traceId: incident.traceId, incidentId: incident.id, reason, fromPhase });
    return { kind: "ADVANCED", change: changeOf(incident, now, "NOTIFYING_2ND", 2), afterCommit: started.afterCommit };
  }

  return {
    async RECHECK(input) {
      const { incident } = input;
      const isActive = incident.recheckRequestId !== null && incident.recheckResult === null;
      if (isSecondStep(incident)) {
        if (!isActive) {
          // 요청 없이 `RECHECK`에 있는 사건(위험 지속 판정 뒤 119 접수 전에 멈춤 등): 재확인을 처음부터 다시 합니다.
          return restart(input, "RECHECK_RESTART", "RECHECK");
        }
        return recheckSecondStep(input, await judge(incident, input.ctx.tx));
      }
      if (isLateRecord(incident)) {
        const verdict: RecheckVerdict = isActive ? await judge(incident, input.ctx.tx) : { result: "UNKNOWN", reason: "NO_REQUEST" };
        return recheckLateRecord(input, verdict);
      }
      return { kind: "NO_CHANGE", reason: "NOT_IN_STEP" };
    },

    async CALL_HOLD(input) {
      // 119 보류 끝: 그사이 조치가 없었으면(아직 2단계) 재확인을 한 번 더 합니다. 출동 확인 끝의 보류(`DISPATCH_NO_REPLY`)는 #135입니다.
      if (!isSecondStep(input.incident) || input.incident.callHoldReason === null) {
        return { kind: "NO_CHANGE", reason: "NOT_IN_STEP" };
      }
      // 이 이력(`CALL_HOLD_END_REASON`)의 시각이 "보류 끝의 재확인을 시작한 때"입니다(DLQ 처리기의 부록 B 309·311번 판정, #566).
      return restart(input, CALL_HOLD_END_REASON, "CALL_HOLD");
    },

    async CAP_DEFERRED(input) {
      // 전체 상한으로 미룬 사건: 재확인부터 다시 합니다(손으로 다시 켜는 절차 없음).
      if (!isSecondStep(input.incident)) {
        return { kind: "NO_CHANGE", reason: "NOT_IN_STEP" };
      }
      return restart(input, "CAP_DEFERRED_RETRY", "CAP_DEFERRED");
    },
  };
}
