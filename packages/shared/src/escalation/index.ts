// `@ai-care/shared/escalation`: 확인·조치 타이머와 2차 전이, 단계별 처리기 등록표 (명세 03 F-ESC-02, 이슈 #103),
// 재확인·119 보류·상한 확인 (명세 03 F-ESC-03, 이슈 #105).
// api(사건 생성·열람·배정 변경), 긴급 워커(타이머 메시지), 주기 점검(#107), DLQ 처리기가 같은 함수를 씁니다.
export {
  alertUnhandledPhase,
  createEscalationPhaseRegistry,
  isTimerCurrent,
  runEscalationPhase,
  type EscalationPhaseHandler,
  type EscalationPhaseRegistry,
  type EscalationRunResult,
  type IncidentChange,
  type IncidentRow,
  type PhaseHandlerInput,
  type PhaseHandlerResult,
  type TimerRef,
} from "./phase-registry.js";
export { CALL_HOLD_ALERT_NOTIFICATIONS_KEY, countRecipientCallsToday, countSystemCallsInWindow, createCallCapGate, type CallCapConfig, type CallCapGateDeps } from "./call-gate.js";
export { findAlertAssignees, findLinkedGuardians, requestFirstStep, requestGuardianFallAlerts, type FirstStepInput } from "./first-step.js";
export { absenceOpsAlert, applyFirstStepAbsence, decideFirstStepAbsence, findAbsentUsers, type FirstStepAbsence, type FirstStepOutcome } from "./absence.js";
export { lyingMinutesAt, notifyGuardiansOfLyingChain, requestLyingCheck, type LyingCheckIncident } from "./lying-check.js";
export {
  createIncidentClosedHandler,
  enqueueIncidentReportOnce,
  needsIncidentReport,
  type IncidentClosedCommitted,
  type IncidentClosedDeps,
  type IncidentClosedResult,
} from "./incident-closed.js";
export { notifyReassignedAssignees, type AssignmentChange } from "./reassignment.js";
export {
  beginRecheck,
  createRecheckRequester,
  createRecordingDevicePush,
  decideRecheck,
  enqueueRecheckTimer,
  type BeginRecheckResult,
  type RecheckReason,
  type RecheckRequester,
  type RecheckRequesterDeps,
  type RecheckVerdict,
} from "./recheck.js";
export { createRecheckHandlers, isAutoCallEligible, NOT_ELIGIBLE_ALERT_NOTIFICATIONS_KEY, type RecheckHandlerDeps } from "./recheck-handlers.js";
export { isMockFallIncident, isUnobservedCandidate, mockFallRecheckVerdict } from "./mock-fall.js";
export {
  createTimerScheduleFailureHook,
  handleTimerScheduleFailure,
  type EscalateTo119OnScheduleFailure,
  type TimerScheduleFailureDeps,
  type TimerScheduleFailureOutcome,
} from "./schedule-failure.js";
export { createStepTimeoutHandlers, escalateToSecond, type StepChangeReason, type StepTimeoutConfig, type StepTimeoutDeps } from "./step-timeout.js";
export {
  createEscalationTimerGuard,
  createEscalationTimerHandler,
  MalformedTimerMessageError,
  UnhandledEscalationPhaseError,
  type EscalationTimerCommit,
  type EscalationTimerHandlerDeps,
} from "./timer-handler.js";
export {
  dbNow,
  enqueueEscalationTimer,
  escalationTimerKey,
  isChainActive,
  readTimerDueAt,
  registerActionTimer,
  scheduleReadTimer,
  secondsAfter,
  STEP_STATUS,
  type ActionTimerResult,
  type AlertTimerConfig,
  type EscalationTimerInput,
} from "./timers.js";
export { createCallRetryHandlers, type CallRetryHandlerDeps } from "./call-retry.js";
export { lateMsOf, withResumeRules, type ResumeRulesDeps } from "./resume-rules.js";
export {
  findDueIncidents,
  startEscalationSweep,
  sweepDueIncidents,
  type EscalationSweepDeps,
  type EscalationSweeper,
  type EscalationSweepResult,
} from "./sweep.js";
export {
  confirmIncidentState,
  createUnobservedHandlers,
  enterUnobserved,
  hasFreshVisibleSummary,
  isObservedAgain,
  isUnobserved,
  releaseUnobserved,
  runUnobservedCheck,
  startUnobservedDetector,
  UNOBSERVED_FROM_PHASES,
  type ReportUnobserved,
  type StateConfirmationResult,
  type UnobservedCheckDeps,
  type UnobservedCheckResult,
  type UnobservedConfig,
  type UnobservedTransition,
} from "./unobserved.js";
export { createDlqPhaseRegistry, dlqProcessedKey, processDlqMessage, startDlqConsumer, type DlqConsumer, type DlqHandledReason, type DlqOutcome, type DlqProcessorDeps } from "./dlq.js";
export { createEmergencyCallAdapters, createEmergencyPhaseRegistry, type EmergencyPhaseRegistryDeps } from "./emergency-registry.js";
export { chooseSweepTrigger, createDlqSweepEscalation, type DlqSweepEscalationDeps } from "./dlq-sweep.js";
export {
  applyRecovery,
  closeRecoveryPending,
  createRecoveryApplier,
  createRecoveryRenoticeHandlers,
  createRecoveryWatch,
  RECOVERABLE_STATUSES,
  requestRecoveryNotices,
  withRecoveryCheck,
  type CloseRecoveryResult,
  type NotifyRecovered119,
  type RecoveryApplierDeps,
  type RecoveryResult,
  type RecoveryWatch,
} from "./recovery.js";
export {
  closeCheckTargetOf,
  createCloseCheckHandlers,
  createCloseCheckWatch,
  findCloseCheckAlerted,
  isCloseCheckTarget,
  startCloseCheck,
  type CloseCheckConfig,
  type CloseCheckHandlerDeps,
  type CloseCheckStage,
  type CloseCheckWatch,
} from "./close-check.js";
export {
  DISPATCH_REASK_MAX_COUNT,
  enterDispatchHold,
  isDispatchCheckTarget,
  lastDispatchStage,
  replyDispatchCheck,
  startDispatchCheck,
  withDispatchCheck,
  type DispatchCheckConfig,
  type DispatchCheckHandlerDeps,
  type DispatchCheckStage,
  type DispatchHoldDeps,
  type DispatchReplyResult,
} from "./dispatch-check.js";
export { createIncidentModeStarter, type IncidentModeStarterDeps } from "./mode-start.js";
export {
  cancelHelpRequest,
  createHelpGraceHandlers,
  createHelpRequest,
  escalateByHelp,
  helpCancelRemainingSec,
  noRecipientPhones,
  replySelfCheck,
  requestSelfChecks,
  type CancelHelpRequestResult,
  type CreateHelpRequestInput,
  type CreateHelpRequestResult,
  type HelpRequestConfig,
  type HelpRequestDeps,
  type RecipientPhoneDirectory,
  type ReportHelp119,
  type SelfCheckResult,
} from "./help-request.js";
