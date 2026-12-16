// 시뮬레이터의 부품. 명령줄은 `cli.ts`입니다.
export { createApiClient, parseConfigResponse, parseEventResponse, type ApiClient, type DeviceConfigResult, type EventResult, type FetchLike } from "./api.js";
export { chooseConfigVersion, type ConfigVersionChoice } from "./config-version.js";
export { buildActivityBatchEvent, buildFallClip, buildFallEvent, buildHeartbeatEvent, buildLyingEvent, LYING_STILL_SEC, type HeartbeatStatus } from "./events.js";
export { ACTIVITY_PROFILES, buildActivityBuckets, recentHourStarts, runActivityBatches, type ActivityProfileName, type ActivityTarget } from "./activity.js";
export { openDeviceLink, realtimeUrl, AuthRejectedError, type DeviceLink, type SocketFactory, type SocketLike } from "./realtime.js";
export { isScenarioName, runFallScenario, runHeartbeats, runLongLying, SCENARIOS, ScenarioError, systemClock, type Clock, type Scenario, type ScenarioName } from "./scenarios.js";
export { isLoopbackUrl, resolveDeviceToken, signDeviceToken, TokenError } from "./token.js";
