// 기기 상태·끊김 감지·가동률 (F-DEV-04, 이슈 #99). 서버(api)가 heartbeat를 받아 상태를 남기고, 워커가 끊김을 감지합니다.
export {
  DEVICE_STATE_KEYS,
  evaluateDeviceStatus,
  isBelowMinAppVersion,
  isHeartbeatStale,
  readWarningsJson,
  type DeviceStatusConfig,
  type DeviceStatusFacts,
  type DeviceWarningsJson,
} from "./device-warnings.js";
export {
  OFFLINE_NOTICE_STAGES,
  runOfflineCheck,
  startOfflineDetector,
  type OfflineCheckDeps,
  type OfflineCheckResult,
  type OfflineDetectorHandle,
  type OfflineNoticeStage,
} from "./offline-detector.js";
export { findServerDownRanges, recordServerAlive, startServerAliveTicker, type ServerAliveTicker } from "./server-alive.js";
export { computeDeviceDayStats, computeRecipientDayStats, type DeviceDayStats, type TimeRange } from "./device-uptime.js";
// 섀도 낙상 모델 받기 presigned URL (F-DET-02, 이슈 #651). API의 `GET /devices/{deviceId}/shadow-model`이 씁니다.
export {
  createS3ShadowModelUrlSigner,
  SHADOW_MODEL_URL_TTL_SEC,
  type ShadowModelUrlSigner,
  type ShadowModelUrlSignerOptions,
} from "./shadow-model-url.js";
