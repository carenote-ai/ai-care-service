import type { DetectionConfig } from "../config/schema.js";
import type { EmergencyCall } from "../emergency-call/report.js";
import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import type { Outbox } from "../queue/outbox.js";
import { createCallRetryHandlers } from "./call-retry.js";
import { createEscalationPhaseRegistry, type EscalationPhaseRegistry } from "./phase-registry.js";
import type { RecheckRequester } from "./recheck.js";
import { createRecheckHandlers, type RecheckHandlerDeps } from "./recheck-handlers.js";
import { withResumeRules } from "./resume-rules.js";
import { createStepTimeoutHandlers } from "./step-timeout.js";
import { createUnobservedHandlers, type ReportUnobserved } from "./unobserved.js";
import { createRecoveryRenoticeHandlers, withRecoveryCheck, type RecoveryWatch } from "./recovery.js";

// 긴급 워커와 DLQ 처리기가 같이 쓰는 단계별 처리기 등록표(#103, #107 할 일 5).
// 타이머 메시지·주기 점검이 어느 프로그램에서 돌든 같은 처리기와 같은 늦어진 사건 규칙을 거치도록 한 곳에서 만듭니다.
// 프로그램마다 다른 것은 119로 넘기는 함수(`escalateTo119`)뿐입니다. DLQ 처리기는 접수 사유를 알림 발송 여부로 고릅니다(#107 할 일 6, `dlq-sweep.ts`).
//
// 다른 다음 동작의 처리기는 그 이슈가 여기에 묶음을 더합니다: `DISPATCH_CHECK`·`CLOSE_CHECK`(#135), `HELP_GRACE`(#170).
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
}

export function createEmergencyPhaseRegistry(deps: EmergencyPhaseRegistryDeps): EscalationPhaseRegistry {
  const { config, logger, sendOpsAlert, requester } = deps;
  return withRecoveryCheck(
    withResumeRules(
      createEscalationPhaseRegistry(
        createStepTimeoutHandlers({ alert: config.alert, logger, requester }),
        createRecheckHandlers({ config, logger, requester, sendOpsAlert, escalateTo119: deps.escalateTo119 }),
        createCallRetryHandlers({ alert: config.alert, retryAcceptance: deps.retryAcceptance }),
        createUnobservedHandlers({ alert: config.alert, logger, reportUnobserved: deps.reportUnobserved }),
        // `RECOVERY_RENOTICE`(#109): 회복 확인 대기의 재통보 1번과 2차 일반 알림. 119는 없습니다.
        createRecoveryRenoticeHandlers({ logger }),
      ),
      { alert: config.alert, logger, sendOpsAlert },
    ),
    { watch: deps.recoveryWatch, alert: config.alert, logger },
  );
}

/**
 * 119 접수 공통 함수(#104)를 등록표·주기 점검이 부르는 모양으로 감쌉니다. 긴급 워커와 DLQ 처리기가 같이 씁니다.
 * 119 접수 함수가 켜져 있지 않으면(`null`) 로그만 남기고, 사건은 마감 시각과 다음 점검에 맡깁니다.
 */
export function createEmergencyCallAdapters(deps: { emergencyCall: EmergencyCall | null; outbox: Outbox; logger: Logger }): {
  retryAcceptance: (incidentId: string) => Promise<void>;
  reportUnobserved: ReportUnobserved;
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
  };
}
