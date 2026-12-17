// `@ai-care/shared/emergency-call`: 모의 119 신고(Discord 119 채널)와 119 접수 공통 함수 (명세 03 F-ESC-07, F-ESC-03 5번, 이슈 #104).
// API 서버, 긴급 워커, DLQ 처리기가 같은 함수를 씁니다.
export {
  createEmergencyCall,
  EMERGENCY_QUEUE_VISIBILITY_SEC,
  emergencyCallPolicyFromConfig,
  inFlightSecOf,
  listUnacceptedEmergencyCalls,
  worstCaseCallSec,
  type EmergencyCall,
  type EmergencyCallClock,
  type EmergencyCallDeps,
  type EmergencyCallGate,
  type EmergencyCallNoChange,
  type EmergencyCallPolicy,
  type EmergencyCallRequest,
  type EmergencyCallResult,
  type RecoveryNoticeResult,
} from "./report.js";
export { ADMIN_CALL_PATH, ADMIN_WEB_BASE_URL_ENV, adminCallLink, DISCORD_CONTENT_MAX, MOCK_FALL_MESSAGE_PREFIX, renderMock119Message, TRIGGER_LABEL, type Mock119MessageInput } from "./message.js";
export {
  createDiscordMock119Transport,
  createMock119TransportFromEnv,
  FakeMock119Transport,
  MOCK_119_PROVIDER_ENV,
  MOCK_119_WEBHOOK_ENV,
  type DiscordMock119Options,
  type FakeMock119Step,
  type Mock119SendResult,
  type Mock119Transport,
  type Mock119TransportFromEnvOptions,
} from "./webhook.js";
export { createEmergencyCallFromEnv, createLazyEmergencyEscalation, type EmergencyCallFromEnvOptions } from "./runtime.js";
