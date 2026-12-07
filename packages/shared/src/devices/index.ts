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
export { computeDeviceDayStats, computeRecipientDayStats, type DeviceDayStats, type TimeRange } from "./device-uptime.js";
