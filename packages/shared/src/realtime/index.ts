// `@ai-care/shared/realtime`: 실시간(WebSocket) 기능이 api·worker·dlq-handler 사이에서 함께 쓰는 것 (이슈 #101).
export { createIoRedis, createMemoryRedisHub, type MemoryRedisHub, type RedisLike } from "./redis.js";
export { clearDevicePresence, devicePresenceKey, isDeviceConnected, markDeviceConnected } from "./presence.js";
export { DeviceCommandType, parseBusMessage, REALTIME_CHANNEL, RealtimeBusMessage } from "./bus.js";
export { createIncidentUpdatedNotifier, type IncidentUpdatedInput, type NotifyIncidentUpdated } from "./incident-updated.js";
export {
  decideIncidentModeKeep,
  MODE_KEEP_CONDITIONS,
  type ModeKeepCondition,
  type ModeKeepConditions,
  type ModeKeepDecision,
  type ModeKeepIncident,
} from "./incident-mode.js";
export {
  createDbModeConditions,
  findActiveRecipientDevices,
  publishDeviceCommand,
  stopIncidentModeIfDone,
  type IncidentModeStopDeps,
  type IncidentModeStopResult,
} from "./incident-mode-stop.js";
export {
  advanceDeviceRecheckSeq,
  countRecheckRejection,
  endRecheckJudgment,
  isSupersededRecheckRequest,
  judgmentKey,
  latestFrameKey,
  markRecheckVerified,
  MOVEMENT_WINDOW_SEC,
  movementOf,
  readCameraPresence,
  readIncidentJudgment,
  type CameraPresence,
  readLatestFrame,
  readPostureSummaries,
  readRecheckCameras,
  recordFrameForJudgment,
  postureSummaryField,
  SKELETON_TTL_SEC,
  startRecheckJudgment,
  storeLatestFrame,
  storePostureSummary,
  type FrameInput,
  type IncidentJudgment,
  type LatestFrame,
  type PostureSummaryRecord,
  type RecheckCamera,
} from "./skeleton-store.js";
export {
  createLiveKitRoomService,
  liveKitConfigFromEnv,
  LIVEKIT_REQUEST_TIMEOUT_MS,
  LiveKitRequestError,
  liveRoomNameOf,
  signLiveKitToken,
  verifyLiveKitJwt,
  verifyLiveKitWebhook,
  type LiveKitConfig,
  type LiveKitRoomService,
  type LiveKitVideoGrant,
} from "./livekit.js";
export {
  closeLiveRoomRow,
  createCloseLiveView,
  createLinkExpireHandler,
  createLiveRoomCloseHandler,
  publishLiveClosed,
  type LinkExpireDeps,
  type LiveExpireResult,
  type LiveRoomCloseDeps,
  type LiveRoomRow,
} from "./live-room.js";
