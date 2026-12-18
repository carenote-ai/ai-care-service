// 시뮬레이터의 기본값. 값은 시드(`backend/api/src/seed/ids.ts`)의 시뮬레이터 기기와 같아야 합니다.
// 같은 값을 `backend/api/src/seed/simulator-compat.test.ts`가 시드 쪽에서 다시 확인합니다.

/** 로컬 API 기본 주소. 포트는 `API_PORT`(없으면 3000)를 따릅니다. */
export const DEFAULT_API_PORT = 3000;

/** 모든 API 경로의 접두사 (공통 규약 5-1) */
export const API_PREFIX = "/api/v1";

/** 시드가 넣는 시뮬레이터 전용 기기. 대상자는 시드의 가상 대상자이고 "데모 모드 허용"이 켜져 있습니다. */
export const SIMULATOR_DEVICE_ID = "50000000-0000-4000-8000-000000000003";
/** 시드가 `devices.token_id`에 넣는 값. 로컬 서명 토큰의 `jti`가 됩니다. */
export const SIMULATOR_TOKEN_ID = "seed-device-token-simulator";

/** 시드가 넣는 시뮬레이터 전용 대상자 폰(`recipient_devices`). 시뮬레이터 기기와 같은 대상자의 폰이고, 도움 요청(#170)은 이 폰의 토큰으로 보냅니다. */
export const SIMULATOR_PHONE_ID = "52000000-0000-4000-8000-000000000001";
/** 시드가 `recipient_devices.token_id`에 넣는 값. 로컬 서명 대상자 폰 토큰의 `jti`가 됩니다. */
export const SIMULATOR_PHONE_TOKEN_ID = "seed-recipient-phone-token-simulator";

/** 감지 앱이 요청 헤더 `X-App-Version`에 싣는 버전 형식(`주.부.수`)의 시뮬레이터 값. 시드의 기기 버전과 같습니다. */
export const SIMULATOR_APP_VERSION = "0.1.0";

/** 사건 모드의 좌표 전송 빈도(초당 프레임). `config/detection.yaml`의 `incident.skeleton_stream_fps`와 같게 시작합니다. */
export const DEFAULT_STREAM_FPS = 5;

/** 사건이 끝나지 않아도 이 시간이 지나면 시뮬레이터를 끝냅니다(초). */
export const DEFAULT_MAX_SECONDS = 300;

/**
 * 사건 모드 동안 사건이 끝났는지(`GET /devices/{deviceId}/state`) 묻는 간격(초).
 * 명세 06장 2-3은 감지 앱이 30초마다 부른다고 정합니다. 시뮬레이터는 시연에서 사건이 끝난 뒤 몇 초 안에 멈추려고 2초를 씁니다.
 * 감지 앱(#122·#175)은 이 값을 따르지 않습니다.
 */
export const DEFAULT_STATE_CHECK_SEC = 2;

/** 상태 조회 한 번의 시간 제한(ms). 좌표 루프가 조회를 기다리는 동안 좌표가 끊기지 않게 조회 간격보다 짧게 둡니다. */
export const STATE_CHECK_TIMEOUT_MS = 1500;

/** 감지 앱의 heartbeat 주기(초). `config/detection.yaml`의 `device.heartbeat_interval_sec`와 같습니다. */
export const HEARTBEAT_INTERVAL_SEC = 60;

/**
 * 서버에서 설정 버전을 받지 못했을 때 싣는 `configVersion`. 서버는 지금·직전 설정 버전만 받으므로(#95)
 * 이 값을 실은 낙상은 점수 불일치(`CONFIG_VERSION_UNKNOWN`)가 됩니다. 평소에는 `GET /devices/{deviceId}/config`의 값을 씁니다.
 */
export const DEFAULT_CONFIG_VERSION = "simulator-local";

/** `simulate activity`가 기본으로 보내는 시간 수. 지금 시각 바로 앞의 끝난 1시간부터 거슬러 셉니다(#380). */
export const DEFAULT_ACTIVITY_HOURS = 3;

/** `simulate activity --hours`의 상한. 하루치를 넘게 보내지 않습니다. */
export const MAX_ACTIVITY_HOURS = 24;

/** 도움 요청 각본 `cancel`이 요청을 보낸 뒤 취소를 누르기까지 기다리는 시간(초). 서버의 취소 유예(`help.cancel_grace_sec`, 5초)보다 짧아야 합니다. */
export const HELP_CANCEL_AFTER_SEC = 1;

/** 도움 요청 각본 `call`이 취소 마감 뒤에 119 접수 결과를 기다리는 시간(초). 이 안에 `ACCEPTED`나 `FAILED`가 보이지 않으면 경고만 남깁니다. */
export const HELP_CALL_WATCH_SEC = 30;

/** 도움 요청 각본이 접수 결과를 묻는 간격(초) */
export const HELP_POLL_SEC = 1;
