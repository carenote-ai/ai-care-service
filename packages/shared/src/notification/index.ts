// `@ai-care/shared/notification`: 알림 발송 처리를 api·worker·dlq-handler가 함께 쓰는 것 (이슈 #102).
export { safeFailReason, type DispatchRequest, type DispatchResult, type NotificationDispatcher } from "./dispatcher.js";
export { createFakeDispatcher, type FakeDispatcher, type FakeDispatcherOptions } from "./fake-dispatcher.js";
export { createRecordingDispatcher, type RecordingDispatcherDeps } from "./recording-dispatcher.js";
export {
  markNotificationFailed,
  pushRetryVisibilitySec,
  createPushSendHandler,
  firstNotifyLatencyMs,
  NotificationNotFoundError,
  PushDispatchError,
  type PushSendHandlerDeps,
  type PushSendResult,
} from "./push-send-handler.js";
export { requestNoResponseNotifications } from "./no-response.js";
export { checkPushFailureRate, startPushFailureMonitor, type PushFailureMonitorDeps } from "./push-failure-monitor.js";
export { deriveAckToken, hashAckToken, issueAckToken, matchesStoredAckTokenHash, openAckToken, type AckTokenCheck } from "./ack-token.js";
export {
  buildFcmData,
  createCombinedDispatcher,
  createDbFcmTokenStore,
  createFcmDevicePush,
  createFcmDispatcher,
  createFcmHttpClient,
  createGoogleFcmClient,
  createVerifiedGoogleFcmClient,
  verifyFcmCredentials,
  type FcmClient,
  type FcmDispatcherDeps,
  type FcmFailureCode,
  type FcmHttpClientDeps,
  type FcmMessage,
  type FcmSendOutcome,
  type FcmTokenStore,
  type PushTokenOwner,
} from "./fcm-dispatcher.js";
export { resolvePushProvider } from "./push-provider.js";
