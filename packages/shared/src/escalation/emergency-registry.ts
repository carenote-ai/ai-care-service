import type { DetectionConfig } from "../config/schema.js";
import type { EmergencyCall } from "../emergency-call/report.js";
import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import type { Outbox } from "../queue/outbox.js";
import { createCallRetryHandlers } from "./call-retry.js";
import { createEscalationPhaseRegistry, type EscalationPhaseHandler, type EscalationPhaseRegistry } from "./phase-registry.js";
import type { RecheckRequester } from "./recheck.js";
import { createRecheckHandlers, type RecheckHandlerDeps } from "./recheck-handlers.js";
import { withResumeRules } from "./resume-rules.js";
import { createStepTimeoutHandlers } from "./step-timeout.js";
import { createUnobservedHandlers, type ReportUnobserved } from "./unobserved.js";
import { createRecoveryRenoticeHandlers, withRecoveryCheck, type RecoveryWatch } from "./recovery.js";
import { createCloseCheckHandlers, type CloseCheckWatch } from "./close-check.js";
import { withDispatchCheck, type DispatchCheckHandlerDeps } from "./dispatch-check.js";
import { createHelpGraceHandlers, type ReportHelp119 } from "./help-request.js";

// 긴급 워커와 DLQ 처리기가 같이 쓰는 단계별 처리기 등록표(#103, #107 할 일 5).
// 타이머 메시지·주기 점검이 어느 프로그램에서 돌든 같은 처리기와 같은 늦어진 사건 규칙을 거치도록 한 곳에서 만듭니다.
// 프로그램마다 다른 것은 119로 넘기는 함수(`escalateTo119`)뿐입니다. DLQ 처리기는 접수 사유를 알림 발송 여부로 고릅니다(#107 할 일 6, `dlq-sweep.ts`).
//
// 도움 요청 취소 유예(`HELP_GRACE`)는 #170입니다.
// 끝난 사건의 닫은 뒤 확인(`CLOSE_CHECK`)과 출동 확인(`DISPATCH_CHECK`, 그 끝의 119 보류·재확인 갈래)은 #135입니다.
// 확인·조치 대기 처리기 앞에는 회복 확인(`withRecoveryCheck`, #109)을 씌워 단계를 넘기기 전에 회복을 다시 봅니다.

export interface EmergencyPhaseRegistryDeps {
  config: DetectionConfig;
  logger: Logger;
  sendOpsAlert: SendOpsAlert;
  requester: RecheckRequester;
  /** 재확인에서 위험 지속일 때 커밋한 뒤 부릅니다(#105). */
  escalateTo119: RecheckHandlerDeps["escalateTo119"];
  /** `CALL_RETRY`(#107): 접수만 다시 시도합니다. */
  retryAcceptance: (incidentId: string) => Promise<unknown>;
  /** `UNOBSERVED`(#129): 마감까지 조치·풀림이 없으면 재확인 없이 119(사유 `UNOBSERVED`). */
  reportUnobserved: ReportUnobserved;
  /** 단계를 넘기기 전에 회복을 보는 판정 자료(#109 `createRecoveryWatch`). */
  recoveryWatch: RecoveryWatch;
  /** 닫은 뒤 확인의 자세 판정 자료(#135 `createCloseCheckWatch`). */
  closeCheckWatch: CloseCheckWatch;
  /** 출동 확인 끝의 119(#135). 사건 상태는 `RESOLVED` 그대로 접수 기록과 호출만 합니다(`createEmergencyCallAdapters`의 같은 이름). */
  reportDispatch119: DispatchCheckHandlerDeps["reportDispatch119"];
  /** 도움 요청 취소 유예가 지난 뒤의 119(#170, 사유 `HELP_REQUEST`). `createEmergencyCallAdapters`의 같은 이름. */
  reportHelp119: ReportHelp119;
  /** 출동 확인 끝 재확인을 시작할 때 사건 모드를 다시 켭니다(`INCIDENT_MODE_START`, 명세 F-INC-07 1번). */
  startIncidentMode?: DispatchCheckHandlerDeps["startIncidentMode"];
  /**
   * 닫은 뒤 확인·출동 확인이 끝나 사건 모드 유지 조건이 모두 사라졌을 수 있을 때, 커밋한 뒤 부릅니다(`stopIncidentModeIfDone`).
   * 유지 판정은 그 함수가 하고(`decideIncidentModeKeep`), 이미 멈췄으면 아무것도 보내지 않습니다. 생략하면 부르지 않습니다.
   */
  stopIncidentModeIfDone?: (input: { incidentId: string; traceId: string }) => Promise<unknown>;
}

/**
 * 닫은 뒤 확인(`CLOSE_CHECK`)·출동 확인(`DISPATCH_CHECK`)과 그 끝의 재확인(`RECHECK`, 출동 확인 끝 갈래만)이 끝난 뒤
 * 사건 모드를 끌 수 있는지 봅니다(명세 F-INC-07 1번 "남은 조건이 끝나는 쪽이 같은 함수를 부름", #134·#135).
 * 처리기가 사건을 바꿨을 때(`ADVANCED`)만 커밋 뒤 일에 붙이고, 던져도 처리 결과는 그대로(오류 로그만) 둡니다.
 */
export function withModeStopAfterChecks(
  registry: EscalationPhaseRegistry,
  deps: { stopIncidentModeIfDone: NonNullable<EmergencyPhaseRegistryDeps["stopIncidentModeIfDone"]>; logger: Logger },
): EscalationPhaseRegistry {
  const wrap = (handler: EscalationPhaseHandler | undefined, applies: (input: Parameters<EscalationPhaseHandler>[0]) => boolean): EscalationPhaseHandler | undefined => {
    if (!handler) {
      return undefined;
    }
    return async (input) => {
      const isTarget = applies(input);
      const result = await handler(input);
      if (!isTarget || result.kind !== "ADVANCED") {
        return result;
      }
      const { incident } = input;
      const previous = result.afterCommit;
      return {
        ...result,
        afterCommit: async () => {
          await previous?.();
          try {
            await deps.stopIncidentModeIfDone({ incidentId: incident.id, traceId: incident.traceId });
          } catch (error) {
            deps.logger.error("확인이 끝난 뒤 사건 모드 중지 확인 실패", { traceId: incident.traceId, incidentId: incident.id, reason: error instanceof Error ? error.name : "UNKNOWN" });
          }
        },
      };
    };
  };
  const always = () => true;
  const isDispatchRecheck = ({ incident }: Parameters<EscalationPhaseHandler>[0]) => incident.status === "RESOLVED" && incident.callHoldReason === "DISPATCH_NO_REPLY";
  const wrapped: Partial<Record<keyof EscalationPhaseRegistry, EscalationPhaseHandler | undefined>> = {
    CLOSE_CHECK: wrap(registry.CLOSE_CHECK, always),
    DISPATCH_CHECK: wrap(registry.DISPATCH_CHECK, always),
    RECHECK: wrap(registry.RECHECK, isDispatchRecheck),
  };
  const merged: Partial<Record<string, EscalationPhaseHandler>> = { ...registry };
  for (const [phase, handler] of Object.entries(wrapped)) {
    if (handler) {
      merged[phase] = handler;
    }
  }
  return Object.freeze(merged) as EscalationPhaseRegistry;
}

export function createEmergencyPhaseRegistry(deps: EmergencyPhaseRegistryDeps): EscalationPhaseRegistry {
  const { config, logger, sendOpsAlert, requester } = deps;
  const registry = withRecoveryCheck(
    withResumeRules(
      // `DISPATCH_CHECK`와 출동 확인 끝의 `CALL_HOLD`·`RECHECK` 갈래(#135). 그 밖의 사건은 #105의 처리기로 넘깁니다.
      withDispatchCheck(
        createEscalationPhaseRegistry(
          createStepTimeoutHandlers({ alert: config.alert, logger, requester }),
          createRecheckHandlers({ config, logger, requester, sendOpsAlert, escalateTo119: deps.escalateTo119 }),
          createCallRetryHandlers({ alert: config.alert, retryAcceptance: deps.retryAcceptance }),
          createUnobservedHandlers({ alert: config.alert, logger, reportUnobserved: deps.reportUnobserved }),
          // `RECOVERY_RENOTICE`(#109): 회복 확인 대기의 재통보 1번과 2차 일반 알림. 119는 없습니다.
          createRecoveryRenoticeHandlers({ logger }),
          // `CLOSE_CHECK`(#135): 오탐으로 닫은 뒤 30초 동안 앉거나 서지 않으면 다른 담당자에게 확인 요청. 119는 없습니다.
          createCloseCheckHandlers({ alert: config.alert, watch: deps.closeCheckWatch, logger }),
          // `HELP_GRACE`(#170): 도움 요청 뒤 취소 유예가 지나면 재확인 없이 119.
          createHelpGraceHandlers({ reportHelp119: deps.reportHelp119, alert: config.alert, logger }),
        ),
        {
          config: { incident: config.incident, alert: config.alert },
          logger,
          sendOpsAlert,
          requester,
          reportDispatch119: deps.reportDispatch119,
          ...(deps.startIncidentMode ? { startIncidentMode: deps.startIncidentMode } : {}),
        },
      ),
      { alert: config.alert, logger, sendOpsAlert },
    ),
    { watch: deps.recoveryWatch, alert: config.alert, logger },
  );
  return deps.stopIncidentModeIfDone ? withModeStopAfterChecks(registry, { stopIncidentModeIfDone: deps.stopIncidentModeIfDone, logger }) : registry;
}

/**
 * 119 접수 공통 함수(#104)를 등록표·주기 점검이 부르는 모양으로 감쌉니다. 긴급 워커와 DLQ 처리기가 같이 씁니다.
 * 119 접수 함수가 켜져 있지 않으면(`null`) 로그만 남기고, 사건은 마감 시각과 다음 점검에 맡깁니다.
 */
export function createEmergencyCallAdapters(deps: { emergencyCall: EmergencyCall | null; outbox: Outbox; logger: Logger }): {
  retryAcceptance: (incidentId: string) => Promise<void>;
  reportUnobserved: ReportUnobserved;
  reportDispatch119: DispatchCheckHandlerDeps["reportDispatch119"];
  reportHelp119: ReportHelp119;
} {
  const { emergencyCall, outbox, logger } = deps;
  return {
    // 접수만 다시 시도(#107 `CALL_RETRY`, #292).
    async retryAcceptance(incidentId) {
      if (!emergencyCall) {
        logger.error("119 접수 재시도 대상이 있지만 119 접수 함수가 켜져 있지 않음", { incidentId });
        return;
      }
      await emergencyCall.retryAcceptance(outbox, { incidentId });
    },
    // "상태를 볼 수 없음" 마감의 119(#129, 사유 `UNOBSERVED`). 재확인 없이 접수 공통 함수로 넘깁니다(하루·시스템 상한은 게이트가 셈).
    async reportUnobserved(incident) {
      if (!emergencyCall) {
        logger.error("상태를 볼 수 없음 마감이지만 119 접수 함수가 켜져 있지 않아 마감 시각과 주기 점검에 맡김", { incidentId: incident.id });
        return;
      }
      // 커밋한 뒤 좌표가 다시 들어와 풀렸으면 접수하지 않습니다(다음 동작이 아직 `UNOBSERVED`일 때만).
      await emergencyCall.report(outbox, { incidentId: incident.id, trigger: "UNOBSERVED", expectedPhase: "UNOBSERVED" });
    },
    // 도움 요청(#170, F-DET-05): 재확인 없이 접수. 사건은 이미 `ESCALATED_119`이라 접수 공통 함수는 상태를 바꾸지 않고 기록과 호출만 합니다.
    // `expectedPhase`가 있으면 그 다음 동작일 때만 접수합니다(그 사이 취소했으면 사건이 닫혀 접수하지 않음).
    async reportHelp119(incident, options) {
      if (!emergencyCall) {
        logger.error("도움 요청으로 119로 넘길 사건이지만 119 접수 함수가 켜져 있지 않음", { traceId: incident.traceId, incidentId: incident.id });
        return;
      }
      const result = await emergencyCall.report(outbox, {
        incidentId: incident.id,
        trigger: "HELP_REQUEST",
        ...(options?.expectedPhase ? { expectedPhase: options.expectedPhase } : {}),
      });
      logger.info("도움 요청의 119 접수 결과", { traceId: incident.traceId, incidentId: incident.id, result: result.kind, ...(result.kind === "NO_CHANGE" ? { reason: result.reason } : {}) });
    },
    // 출동 확인 끝 재확인이 누움(#135, 명세 F-INC-11 4번): 사건 상태는 `RESOLVED` 그대로, 접수 기록과 호출만(사유 `NO_RESPONSE`, G-66).
    // "119 신고됨"은 접수 공통 함수가 1·2차와 보호자에게 보냅니다.
    async reportDispatch119(incident) {
      if (!emergencyCall) {
        logger.error("출동 확인 끝에 119로 넘길 사건이지만 119 접수 함수가 켜져 있지 않음", { traceId: incident.traceId, incidentId: incident.id });
        return;
      }
      const result = await emergencyCall.report(outbox, { incidentId: incident.id, trigger: "NO_RESPONSE", isClosedAllowed: true });
      logger.info("출동 확인 끝의 119 접수 결과", { traceId: incident.traceId, incidentId: incident.id, result: result.kind, ...(result.kind === "NO_CHANGE" ? { reason: result.reason } : {}) });
    },
  };
}
