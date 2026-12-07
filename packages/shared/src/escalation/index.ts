// `@ai-care/shared/escalation`: 확인·조치 타이머와 2차 전이, 단계별 처리기 등록표 (명세 03 F-ESC-02, 이슈 #103).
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
export { notifyReassignedAssignees, type AssignmentChange } from "./reassignment.js";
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
