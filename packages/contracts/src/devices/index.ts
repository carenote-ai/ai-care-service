// 감지 기기 등록 코드(QR)·기기 목록·위치 라벨 수정·토큰 폐기 API의 요청·응답 형식
// (명세 02 F-DEV-01·05, 06장 2-3, 07장 4-3, 05장 `AD-042`·`AD-043`·`AD-050`, 이슈 #94).
// 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
//
// 명세에 필드 이름이 없어 이 파일에서 정한 이름(명세 반영 PR 전까지 `[제안]`):
// - 등록 코드 발급 응답의 `codeId`·`code`·`expiresAt`, 상태 조회의 `status`(`DeviceRegistrationCodeStatus`)·`device`.
// - QR에 넣는 내용 `DeviceRegistrationQrPayload`(`serverUrl`, `code`). 명세는 "서버 주소와 등록 코드만"이라고만 정했습니다.
// - 기기 목록 항목의 `health`(`DeviceStatusView`, #99가 채우는 온라인 여부·경고). `status`는 `DeviceStatus`(`ACTIVE`·`REVOKED`)입니다.
//
// - 등록 코드 교환 `POST /devices`(이슈 #517)의 요청 `DeviceRegistrationRequest`(`code`·`fcmToken`·`appVersion`)와
//   응답 `DeviceRegistrationResponse`(`deviceId`·`deviceToken`·`location`·`label`·`recipient`·`serverTime`).
//   명세 06장 2-3은 경로와 `fcmToken`만 정했으므로 이 이름들도 명세 반영 PR 전까지 `[제안]`입니다.
//   `fcmToken`은 `null`을 허용하고(필드는 빼지 않음), 앱 버전은 헤더가 아니라 본문 `appVersion`으로 받습니다(12/12 결정).
//
// - 등록 코드 원문(`code`)은 발급 응답에 한 번만 싣습니다. 서버는 해시만 저장하고 상태 조회에는 싣지 않습니다.
// - 기기 토큰은 등록 교환 응답(`DeviceRegistrationResponse`)에만 한 번 싣습니다. 그 밖의 어느 응답에도 기기 토큰,
//   토큰 ID(`devices.token_id`), FCM 토큰을 싣지 않습니다.
// - 서버가 지킬 것(교환 응답): 응답 헤더 `cache-control: no-store`. 기기 토큰·대상자 이름·주소는 이 응답에만 한 번 싣고
//   다른 기기의 응답과 로그에는 싣지 않습니다. 이름·주소를 폰에 저장하지 않는 방식은 보안 확인 전입니다(부록 B 79번).
// - 담당자에게 주는 항목(`DeviceListItem`)에는 대상자 이름이 없습니다. 관리자 전체 목록(`AdminDeviceListItem`)만 대상자 번호와 이름을 더합니다.
//
// - "데모 모드 허용"(`devices.is_demo_mode_allowed`, 03 F-DET-08, #162): 기기 목록 항목의 `isDemoModeAllowed`와
//   `PATCH /devices/{deviceId}` 본문의 `isDemoModeAllowed`. 칸 이름은 설정 응답 `device.isDemoModeAllowed`(06장 3-9)와 같습니다.
//
// 넣지 않은 것: 상태·바닥 기준선(`/state`·`/calibration`). 감지 설정(`/config`)은 이 파일 끝에 있습니다(#95).
import { z } from "zod";
import { AppVersion, CursorQuery, DateTime, TimeOfDay, Uuid } from "../common.js";
import { positiveInt, positiveNumber, unitRatio } from "../config-numbers.js";
import { DeviceStatusView } from "../data/device-status.js";
import { CameraLocation, DeviceStatus, PostureSummary, RecipientStatus } from "../enums/index.js";
import { DetectionProfile } from "../settings/index.js";

/** 표시 이름(예: "안방"). 07장 `devices.label`. 길이 상한은 명세에 없어 `[제안]`입니다. */
export const DeviceLabel = z.string().trim().min(1).max(30);

/**
 * 등록 코드 원문. 서버는 base64url 43자를 만듭니다. 길이 상한은 아주 긴 값이 해시 계산까지 가지 않게 하려는 것입니다.
 * 정확한 길이·글자 종류로 좁힐지는 교환 API(#96)에서 정합니다.
 */
export const DeviceRegistrationCodeText = z.string().min(1).max(128);

// ── 등록 코드 발급 `POST /recipients/{recipientId}/device-registration-codes` (관리자) ──

/** 요청 본문. 코드는 이 대상자와 위치 라벨에 묶이고 기기마다 따로 발급합니다(F-DEV-01 3번). */
export const DeviceRegistrationCodeCreateRequest = z.object({
  location: CameraLocation,
  label: DeviceLabel,
});
export type DeviceRegistrationCodeCreateRequest = z.infer<typeof DeviceRegistrationCodeCreateRequest>;

/**
 * 발급 응답 `201`의 `data`. `code`(1회용 등록 코드 원문)는 이 응답에만 있습니다. 화면은 QR로만 보여 주고 저장하지 않습니다.
 * `expiresAt`은 DB 시각 기준 `auth.device_code_ttl_min` 뒤입니다. `serverTime`은 남은 시간을 기기 시계와 상관없이 세려고 싣습니다.
 */
export const DeviceRegistrationCodeCreateResponse = z.looseObject({
  codeId: Uuid,
  code: DeviceRegistrationCodeText,
  location: CameraLocation,
  label: z.string(),
  expiresAt: DateTime,
  serverTime: DateTime,
});
export type DeviceRegistrationCodeCreateResponse = z.infer<typeof DeviceRegistrationCodeCreateResponse>;

/** `https://호스트[:포트]`만 받습니다. 경로·쿼리·계정 정보가 붙은 주소와 https가 아닌 주소는 거부합니다. */
function isHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value;
  } catch {
    return false;
  }
}

/**
 * QR에 넣는 내용(JSON 문자열). 서버 주소와 등록 코드만 넣습니다. 대상자 이름·주소·번호와 위치 라벨은 넣지 않습니다(F-DEV-01 완료 조건).
 * 감지 앱(`DT-020`)은 `serverUrl` + `/api/v1/devices`로 코드를 교환합니다(#96·#95).
 * `serverUrl`은 https 출처만 받습니다. 감지 앱이 이 주소로 등록 코드를 보내고 기기 토큰을 받으므로 평문 http를 막습니다
 * (로컬 개발의 http를 따로 허용할지는 `[제안]`, PR #461 본문).
 */
export const DeviceRegistrationQrPayload = z.strictObject({
  /** API 서버의 출처(`https://호스트`). 경로(`/api/v1`)는 넣지 않습니다. */
  serverUrl: z
    .url({ protocol: /^https$/ })
    // JSON Schema만 보는 쪽(감지 앱)도 같은 조건을 보게 `pattern`으로도 둡니다. zod `refine`은 스키마 파일에 나오지 않습니다.
    .regex(/^https:\/\/[^/?#@\s]+$/)
    .refine(isHttpsOrigin, { message: "https 출처(경로 없음)만 넣을 수 있습니다." }),
  code: DeviceRegistrationCodeText,
});
export type DeviceRegistrationQrPayload = z.infer<typeof DeviceRegistrationQrPayload>;

// ── 등록 코드 교환 `POST /devices` (감지 앱, 인증 없음 — 등록 코드가 자격) ──

/**
 * 요청 본문 `[제안]`. 모르는 필드는 거부합니다. `fcmToken`은 FCM 설정이 없는 감지 앱도 등록되도록 `null`을 허용하되 필드는 빼지 않습니다
 * (DB `devices.fcm_token`은 null 가능). 값이 있으면 `push-tokens`와 같게 1~4096자이고, 빈 문자열은 `null`과 구별되지 않아 거부합니다. `appVersion`은 `devices.app_version`(NOT NULL)을 채우며 `주.부.수`입니다.
 * 코드가 이미 쓰였으면 `REGISTRATION_CODE_USED`, 만료됐으면 `REGISTRATION_CODE_EXPIRED`(`errors/index.ts`)입니다.
 * 없는 코드·틀린 코드의 응답(상태·오류 코드)은 #96 서버 구현에서 정합니다.
 */
export const DeviceRegistrationRequest = z.strictObject({
  code: DeviceRegistrationCodeText,
  fcmToken: z.string().min(1).max(4096).nullable(),
  appVersion: AppVersion,
});
export type DeviceRegistrationRequest = z.infer<typeof DeviceRegistrationRequest>;

/** 응답에 싣는 대상자 정보. 이름과 읍·면·동까지의 주소(`recipients.address_region`)를 등록 응답으로 한 번만 줍니다(F-DEV-02). */
export const DeviceRegistrationRecipient = z.looseObject({
  name: z.string().min(1),
  addressRegion: z.string().min(1),
});
export type DeviceRegistrationRecipient = z.infer<typeof DeviceRegistrationRecipient>;

/**
 * 교환 응답 `201`의 `data` `[제안]`. `deviceToken`은 이 응답에만 한 번 있습니다. 서버는 `cache-control: no-store`로 답하고
 * 토큰·이름·주소를 로그에 남기지 않습니다. 이름·주소를 폰에 저장하는 방식은 보안 확인 전입니다(부록 B 79번).
 */
export const DeviceRegistrationResponse = z.looseObject({
  deviceId: Uuid,
  deviceToken: z.string().min(1),
  location: CameraLocation,
  label: z.string(),
  recipient: DeviceRegistrationRecipient,
  serverTime: DateTime,
});
export type DeviceRegistrationResponse = z.infer<typeof DeviceRegistrationResponse>;

// ── 등록 코드 상태 `GET /device-registration-codes/{codeId}` (관리자) ──

/** 대기(`PENDING`)·사용됨(`USED`)·만료(`EXPIRED`). 쓴 코드는 만료 시각이 지나도 `USED`입니다. */
export const DeviceRegistrationCodeStatus = z.enum(["PENDING", "USED", "EXPIRED"]);
export type DeviceRegistrationCodeStatus = z.infer<typeof DeviceRegistrationCodeStatus>;

/** 이 코드로 등록된 기기. 등록 전이면 상태 응답의 `device`가 `null`입니다. */
export const DeviceRegistrationCodeDevice = z.looseObject({
  id: Uuid,
  location: CameraLocation,
  label: z.string(),
});
export type DeviceRegistrationCodeDevice = z.infer<typeof DeviceRegistrationCodeDevice>;

/** 상태 조회의 `data`. `AD-043`이 3초마다 부릅니다. 코드 원문은 없습니다. */
export const DeviceRegistrationCodeStatusResponse = z.looseObject({
  codeId: Uuid,
  recipientId: Uuid,
  status: DeviceRegistrationCodeStatus,
  expiresAt: DateTime,
  usedAt: DateTime.nullable(),
  device: DeviceRegistrationCodeDevice.nullable(),
  serverTime: DateTime,
});
export type DeviceRegistrationCodeStatusResponse = z.infer<typeof DeviceRegistrationCodeStatusResponse>;

// ── 기기 목록 `GET /recipients/{recipientId}/devices`(담당자·관리자), `GET /devices`(관리자) ──

/** 목록 쿼리. 커서 방식입니다(규약 5-3). */
export const DeviceListQuery = CursorQuery;
export type DeviceListQuery = z.infer<typeof DeviceListQuery>;

/**
 * 기기 한 대. 배정된 담당자와 관리자가 받는 허용 목록입니다.
 * `health`는 온라인 여부·마지막 신호·경고이고 서버가 판정합니다(#99의 `evaluateDeviceStatus`). 화면 칸은 #121이 채웁니다.
 */
export const DeviceListItem = z.looseObject({
  id: Uuid,
  recipientId: Uuid,
  location: CameraLocation,
  label: z.string(),
  status: DeviceStatus,
  /** 등록한 시각(`devices.created_at`) */
  registeredAt: DateTime,
  /** 폐기 시각. 폐기 전이면 `null` */
  revokedAt: DateTime.nullable(),
  health: DeviceStatusView,
  /**
   * "데모 모드 허용"(03 F-DET-08, `AD-050` 전환). 켜진 기기의 사건은 서버가 테스트로 표시합니다(보안 SR-20).
   * 감지 앱은 켜진 기기에서만 `DT-090`(데모 모드)을 엽니다.
   */
  isDemoModeAllowed: z.boolean(),
});
export type DeviceListItem = z.infer<typeof DeviceListItem>;

/** 관리자 전체 목록(`AD-050`)의 한 줄. 대상자 번호와 이름을 더합니다. 주소·전화번호는 없습니다. */
export const AdminDeviceListItem = DeviceListItem.extend({
  recipientCode: z.string(),
  recipientName: z.string(),
});
export type AdminDeviceListItem = z.infer<typeof AdminDeviceListItem>;

// ── 위치 라벨 수정 `PATCH /devices/{deviceId}` (관리자) ──

/**
 * 보낸 필드만 바꿉니다. 한 필드 이상은 있어야 합니다. 응답은 `DeviceListItem`입니다.
 * `isDemoModeAllowed`는 "데모 모드 허용" 켜기·끄기입니다(03 F-DET-08, `AD-050`, #162).
 * "한 필드 이상" 조건은 zod `refine`이라 JSON Schema 파일에는 나오지 않습니다. 서버는 zod로 검사해 빈 본문을 400으로 답합니다.
 */
export const DeviceUpdateRequest = z
  .object({
    location: CameraLocation.optional(),
    label: DeviceLabel.optional(),
    isDemoModeAllowed: z.boolean().optional(),
  })
  .refine((value) => value.location !== undefined || value.label !== undefined || value.isDemoModeAllowed !== undefined, {
    message: "바꿀 항목이 없습니다.",
  });
export type DeviceUpdateRequest = z.infer<typeof DeviceUpdateRequest>;

// ── 토큰 폐기 `POST /devices/{deviceId}/revocation` (관리자) ──

/**
 * 폐기 응답 `200`의 `data`. 이후 그 기기 토큰의 요청은 401 `DEVICE_TOKEN_REVOKED`입니다.
 * 이미 폐기한 기기에 다시 불러도 처음 폐기 시각을 그대로 돌려줍니다(감사 로그는 처음 한 번).
 */
export const DeviceRevocationResponse = z.looseObject({
  id: Uuid,
  status: z.literal("REVOKED"),
  revokedAt: DateTime,
});
export type DeviceRevocationResponse = z.infer<typeof DeviceRevocationResponse>;

// ── 감지 설정 `GET /devices/{deviceId}/config` (감지 앱, 기기 토큰) (명세 02 F-DEV-06, 06장 3-9, 01장 5, 이슈 #95) ──
// 감지 앱은 숫자 기본값이 없어(F-DEV-06 3번) 이 응답의 값만으로 감지합니다. 그래서 `detection`의 칸은 모두 필수이고 `null`이 없습니다.
// 예외는 섀도 모델 해시 `detection.shadow.modelSha256` 하나입니다(감지 판정에 쓰지 않는 값, 선택·`null` 허용, 이슈 #651).
// 칸 하나라도 빠지면 감지 앱은 응답 전체를 버리고 감지를 시작하지 않습니다.
//
// `detection`의 모양은 `config/detection.yaml`(현재 프로필을 합친 값)의 `구역.키`를 camelCase로 바꾼 것입니다.
// 감지 앱의 키 상수(`"절.키"`)와 한 가지 규칙으로 대응하게 하려는 것입니다. 명세 06장 3-9 예시와 다른 곳(PR 본문에 적음, `[제안]`):
// - 예시의 `detection.inferenceFps`는 `detection.device.inferenceFps`, `detection.fall.stillConfirmSec`는 `detection.alert.stillConfirmSec`입니다.
// - 예시에 없는 `minSupportedAppVersion`과 나머지 감지 값을 더했습니다(F-DEV-06 2번 "최소 지원 앱 버전", 이슈 #95 할 일 3·4).
// 고른 구역과 키(허용 목록): `lying`·`fall`·`posture` 전부, `alert`의 무동작 확인·회복 유지, `device`의 감지 폰이 쓰는 키,
// `incident.skeleton_stream_fps`, `shadow`의 감지 앱 키, `live`의 영상 송출 화질과 느려짐 뒤 재개 지연(선택 구역). 서버만 쓰는 키와 비밀값은 싣지 않습니다.
//
// - `meta.serverTime`(서버 시각)이 꼭 있습니다. 감지 폰은 그 값과 자기 시계의 차이를 보정해 취침 시간대를 판정합니다(06장 3-9).
// - 응답에 대상자 이름·주소·번호, 기기 토큰, 토큰 ID, FCM 토큰을 싣지 않습니다(F-DEV-06 완료 조건).
// - 최소 지원 버전보다 낮은 앱에도 같은 응답을 줍니다. 감지를 멈추지 않습니다(F-DEV-06 4번).

/**
 * 설정 버전. 서버가 감지 값(`detection`)으로 만듭니다. 감지 이벤트의 `configVersion`에 그대로 실어 보내면
 * 서버가 그 버전의 값으로 점수를 다시 계산합니다(03 F-DET-03). 글자 형식은 서버가 정하고 받는 쪽은 그대로 돌려보내기만 합니다.
 */
export const DeviceConfigVersion = z.string().min(1).max(64);
export type DeviceConfigVersion = z.infer<typeof DeviceConfigVersion>;

/** 누움 판정 `lying.*` (프로필 값 포함) */
export const DeviceConfigLying = z.looseObject({
  torsoAngleDeg: positiveInt,
  stillWindowSec: positiveInt,
  stillMoveRatio: unitRatio,
  baselineRatio: positiveNumber,
  baselineDays: positiveInt,
  sleepStillMin: positiveInt,
  afterRecoveryStillMin: positiveInt,
  floorMarginRatio: unitRatio,
  floorStillMin: positiveInt,
  nonBedroomStillMin: positiveInt,
  daytimeStillMin: positiveInt,
});
export type DeviceConfigLying = z.infer<typeof DeviceConfigLying>;

/** 낙상 판정 `fall.*` */
export const DeviceConfigFall = z.looseObject({
  scoreThreshold: positiveInt,
  highScoreThreshold: positiveInt,
  clipBeforeSec: positiveInt,
  /**
   * 낙상 클립에 넘어진 때(서 있지 않은 자세가 된 때) 뒤로 더 담는 초(`fall.clip_after_sec`, 03 F-DET-03 2번, 부록 B 344번, #785).
   * 클립은 넘어진 때 앞 `clipBeforeSec`부터 뒤 `clipAfterSec`까지입니다. 선택 칸이고, 칸이 없는 응답(이 칸을 주기 전의 서버)은 감지 앱이 0으로 읽습니다.
   */
  clipAfterSec: z.number().int().min(0).optional(),
  timeContextWeight: z.number().int().min(0),
  hipDropWindowSec: positiveNumber,
  hipDropRatio: unitRatio,
  torsoChangeDeg: positiveInt,
  torsoChangeWindowSec: positiveNumber,
  stillAfterLyingSec: positiveInt,
  /**
   * 낙상 후보 뒤 누움 조건을 볼지(`fall.require_lying`, 관리자 민감도 묶음으로 정함. 06장 3-9, 부록 B 327번, #672).
   * `false`이면 누움 조건 없이 무동작 확인으로 갑니다('시연(앉아도 감지)' 묶음 `sit`만). 선택 칸이고,
   * 칸이 없는 응답(이 칸을 주기 전의 서버)은 감지 앱이 `true`로 읽습니다.
   */
  requireLying: z.boolean().optional(),
  weightHipDrop: z.number().int().min(0),
  weightTorsoChange: z.number().int().min(0),
  weightBoxFlip: z.number().int().min(0),
  weightStill: z.number().int().min(0),
});
export type DeviceConfigFall = z.infer<typeof DeviceConfigFall>;

/** 자세 판정 `posture.*` */
export const DeviceConfigPosture = z.looseObject({
  standingTorsoDeg: positiveInt,
  standingThighRatio: unitRatio,
  voteWindowSec: positiveNumber,
  minLandmarkConfidence: unitRatio,
});
export type DeviceConfigPosture = z.infer<typeof DeviceConfigPosture>;

/** 감지 폰이 재는 알림 타이머 `alert.*` 중 둘 */
export const DeviceConfigAlert = z.looseObject({
  /** 낙상 후 무동작 확인 */
  stillConfirmSec: positiveInt,
  /** 앉음·서 있음이 이 시간 이상이면 회복 */
  recoveryHoldSec: positiveInt,
});
export type DeviceConfigAlert = z.infer<typeof DeviceConfigAlert>;

/** 감지 폰의 주기·추론 값 `device.*` 중 감지 폰이 쓰는 것 */
export const DeviceConfigDevice = z.looseObject({
  heartbeatIntervalSec: positiveInt,
  landmarkBatchIntervalMin: positiveInt,
  inferenceFps: positiveInt,
  thermalFpsSteps: z.array(positiveInt).min(1),
  clockSkewMaxSec: positiveInt,
  /** 이 응답을 다시 받는 주기(분). `device.config_poll_min`(G-03) */
  configPollMin: positiveInt,
  darkLumaThreshold: z.number().int().min(0).max(255),
  darkConfirmSec: positiveInt,
  /** 이 온도(℃) 이상이면 감지 앱이 추론 fps를 `thermalFpsSteps` 순서로 낮춥니다. `device.high_temp_c`(G-03, 02 F-DEV-04) */
  highTempC: z.number().int().min(30).max(100),
  /** 카메라를 열지 못한 채 이만큼(분) 지나면 heartbeat에 카메라 실패를 싣습니다. `device.camera_fail_min`(G-03, 02 F-DEV-04) */
  cameraFailMin: positiveInt,
  statePollSec: positiveInt,
  statePollIncidentSec: positiveInt,
  incidentUnreachableStopMin: positiveInt,
});
export type DeviceConfigDevice = z.infer<typeof DeviceConfigDevice>;

/** 사건 모드 `incident.*` 중 감지 폰이 쓰는 것 */
export const DeviceConfigIncident = z.looseObject({
  /** 사건 모드의 실시간 좌표 전송 빈도 */
  skeletonStreamFps: positiveInt,
});
export type DeviceConfigIncident = z.infer<typeof DeviceConfigIncident>;

/**
 * 영상 송출 화질 `live.video_*`(명세 03 F-LIVE-03 7번, 06장 3-9, 부록 B 365번, 이슈 #1019). 감지 앱이 영상을 보낼 때 씁니다.
 * 서버는 세 칸을 함께 싣습니다. 구역은 선택이고, 구역이 없는 응답(이 구역을 주기 전의 서버)은 감지 앱이 640·480·15로 읽습니다.
 * 서버만 쓰는 `live` 키(`video_fallback_sec`, `ws_ticket_ttl_sec`)는 싣지 않습니다.
 */
export const DeviceConfigLive = z.looseObject({
  /** 가로(픽셀) */
  videoWidth: positiveInt,
  /** 세로(픽셀) */
  videoHeight: positiveInt,
  /** 초당 프레임 수 */
  videoFps: positiveInt,
  /**
   * 느려져 멈춘 송출을 다시 보내기 전에 느려짐이 풀린 상태가 이어져야 하는 시간(초, `live.stream_resume_hold_sec`, 03 F-DET-07, 이슈 #1017).
   * 감지 앱은 발열로 추론 fps가 마지막 단계(`device.thermalFpsSteps`의 끝)까지 내려가면 송출을 멈추고, 풀린 상태가 이만큼 이어지면 같은 방에 다시 보냅니다.
   * 선택 칸입니다. 칸이 없는 응답(이 칸을 주기 전의 서버)이면 감지 앱은 느려져도 송출을 멈추지 않습니다(이전 동작).
   */
  streamResumeHoldSec: positiveInt.optional(),
});
export type DeviceConfigLive = z.infer<typeof DeviceConfigLive>;

/** 섀도 낙상 모델 파일의 SHA-256. 16진수 소문자 64자입니다. 이벤트의 모델 버전(`shadowModel.version`)은 이 값의 앞 12자입니다. */
export const ShadowModelSha256 = z.string().regex(/^[0-9a-f]{64}$/);
export type ShadowModelSha256 = z.infer<typeof ShadowModelSha256>;

/** 섀도 기록 전용 메시지 `shadow.*` 중 감지 앱이 쓰는 것(보관 날 수는 서버만 씀). `[제안]`, 보안 확인 전 */
export const DeviceConfigShadow = z.looseObject({
  recordThreshold: unitRatio,
  recordMinIntervalSec: positiveInt,
  recordMaxPerDay: positiveInt,
  /**
   * 감지 앱이 써야 할 섀도 낙상 모델 파일의 SHA-256(`shadow.model_sha256`, 명세 03 F-DET-02 "모델 파일", 06장 3-9, 이슈 #651).
   * 모델이 없으면 `null`입니다. 서버는 이 칸을 늘 싣지만(값이 없으면 `null`), 이 칸을 주기 전의 서버와 호환하려고 선택으로 둡니다.
   * 감지 앱은 칸이 없으면 `null`로 읽습니다. 이 칸만 `null`을 허용하는 감지 값이고, 감지 판정에는 쓰지 않습니다.
   */
  modelSha256: ShadowModelSha256.nullable().optional(),
});
export type DeviceConfigShadow = z.infer<typeof DeviceConfigShadow>;

/** 감지 값. 현재 프로필을 합친 `config/detection.yaml`의 값입니다. */
export const DeviceConfigDetection = z.looseObject({
  lying: DeviceConfigLying,
  fall: DeviceConfigFall,
  posture: DeviceConfigPosture,
  alert: DeviceConfigAlert,
  device: DeviceConfigDevice,
  incident: DeviceConfigIncident,
  shadow: DeviceConfigShadow,
  /** 영상 송출 화질. 선택 구역입니다(부록 B 365번). */
  live: DeviceConfigLive.optional(),
});
export type DeviceConfigDetection = z.infer<typeof DeviceConfigDetection>;

/** 이 기기의 위치와 바닥 기준선(07장 4-3 `devices`) */
export const DeviceConfigDeviceInfo = z.looseObject({
  location: CameraLocation,
  label: z.string(),
  /** 바닥 기준선(화면 높이 비율 0~1). 아직 맞추지 않았으면 `null` */
  floorLineY: unitRatio.nullable(),
  isDemoModeAllowed: z.boolean(),
});
export type DeviceConfigDeviceInfo = z.infer<typeof DeviceConfigDeviceInfo>;

/** 대상자 쪽 값. 이름·주소·번호는 없습니다. 시각은 한국 시간 `HH:mm`입니다. */
export const DeviceConfigRecipient = z.looseObject({
  sleepStart: TimeOfDay,
  sleepEnd: TimeOfDay,
  /** 실시간 영상 송출 동의(`recipients.live_video_consented_at`이 있으면 참) */
  isLiveVideoConsented: z.boolean(),
  /**
   * 대상자 운영 상태(명세 06장 2-3, F-DEV-06 2번, 부록 B 356번 `[제안]`). 감지 앱은 `ACTIVE`가 아니면 `DT-040`에 "운영 준비 중"을 보여 줍니다.
   * 이 칸이 없는 응답(이 칸을 주기 전의 서버)은 `ACTIVE`로 읽습니다.
   */
  status: RecipientStatus.optional(),
});
export type DeviceConfigRecipient = z.infer<typeof DeviceConfigRecipient>;

/** `GET /devices/{deviceId}/config`의 `data`. `meta.serverTime`이 함께 옵니다. */
export const DeviceConfigResponse = z.looseObject({
  configVersion: DeviceConfigVersion,
  profile: DetectionProfile,
  /** 감지 앱 최소 지원 버전(`device.min_supported_app_version`). 비어 있으면 `null`이고 검사하지 않습니다(G-16). */
  minSupportedAppVersion: AppVersion.nullable(),
  device: DeviceConfigDeviceInfo,
  recipient: DeviceConfigRecipient,
  detection: DeviceConfigDetection,
});
export type DeviceConfigResponse = z.infer<typeof DeviceConfigResponse>;

/**
 * 감지 앱의 LiveKit 송출 지시 (명세 03 F-LIVE-03 1번, 06장 5 `STREAM_START`, 이슈 #185). WebSocket `STREAM_START`의 내용과 같습니다.
 * `token`은 그 방에 송출만 되는 토큰입니다(시청·데이터 송신 불가). 로그에 남기지 않습니다.
 */
export const DeviceStreamInstruction = z.looseObject({
  roomName: z.string().min(1),
  url: z.string().min(1),
  token: z.string().min(1),
});
export type DeviceStreamInstruction = z.infer<typeof DeviceStreamInstruction>;

/**
 * `GET /devices/{deviceId}/state`의 `data` (명세 06장 2-3, 03 F-DET-07 4번). `meta.serverTime`이 함께 옵니다.
 * 사건 모드를 유지할지는 서버가 `INCIDENT_MODE_STOP`을 보낼 때와 같은 판정 함수의 답입니다.
 * 감지 앱(#122)은 `incidentMode`가 거짓이면 좌표 전송을 멈추고, 참이면 `incidentId`로 사건 모드를 시작합니다.
 */
export const DeviceStateResponse = z.looseObject({
  /** 사건 모드를 유지해야 하면 true */
  incidentMode: z.boolean(),
  /** 사건 모드를 유지하는 사건. 아니면 null */
  incidentId: Uuid.nullable(),
  /** 그 대상자에게 `RECOVERY_PENDING` 사건이 있으면 true (G-48) */
  recoveryPending: z.boolean(),
  /** 진행 중인 재확인 요청 번호. 없으면 null. 기기가 좌표와 자세 요약에 실어 보냅니다 (G-74) */
  recheckRequestId: Uuid.nullable(),
  /**
   * 송출 지시(06장 2-3 "송출 지시", 06장 5). 영상 열람에 동의한 대상자의 진행 중인 사건에서 열람 시간이 남아 있으면 싣고, 아니면 null입니다.
   * WebSocket이 끊겨 `STREAM_START`를 받지 못한 감지 앱이 FCM "지시 확인" 신호 뒤 이 값으로 송출을 시작합니다. 칸 이름은 `[제안]`입니다(#185).
   */
  stream: DeviceStreamInstruction.nullable(),
});
export type DeviceStateResponse = z.infer<typeof DeviceStateResponse>;

/**
 * `GET /devices/{deviceId}/state`의 쿼리 (명세 06장 2-3, 03 F-ESC-11, 이슈 #177).
 * 사건 모드의 감지 폰은 30초마다 자세 요약 `posture`를 싣고, 재확인 중이면 상태 조회 응답에서 받은 `recheckRequestId`와
 * 실시간 좌표(`SKELETON_FRAME`)와 이어 세는 순번 `seq`를 함께 싣습니다(부록 B 208·270번). 좌표는 싣지 않습니다.
 * 평소 호출(사건 모드가 아님)에는 아무 칸도 싣지 않습니다.
 * - 재확인 중이 아닐 때도 사건 모드의 감지 폰은 `posture`와 `seq`를 실을 수 있습니다. 서버는 재확인 중이 아니면 요청 번호 없이 온 값을 재확인에 쓰지 않습니다.
 * - `recheckRequestId`를 실으면 `seq`와 `posture`도 함께 싣습니다. 어긋나면 400 `VALIDATION_FAILED`입니다.
 * - 서버는 재확인 중 요청 번호·순번을 재확인 좌표와 같이 검사하고, 통과하지 못하면 409 `RECHECK_DATA_REJECTED`입니다(01장 9).
 */
export const DeviceStateQuery = z
  .object({
    posture: PostureSummary.optional(),
    recheckRequestId: Uuid.optional(),
    seq: z.coerce.number().int().nonnegative().optional(),
  })
  .superRefine((query, ctx) => {
    if (query.recheckRequestId !== undefined && query.seq === undefined) {
      ctx.addIssue({ code: "custom", message: "요청 번호를 보내면 순번도 보냅니다.", path: ["seq"] });
    }
    if (query.recheckRequestId !== undefined && query.posture === undefined) {
      ctx.addIssue({ code: "custom", message: "요청 번호를 보내면 자세 요약도 보냅니다.", path: ["posture"] });
    }
  });
export type DeviceStateQuery = z.output<typeof DeviceStateQuery>;

// ── 바닥 기준선 저장 `PUT /devices/{deviceId}/calibration` (감지 앱, 기기 토큰) (명세 02 F-DEV-03, 06장 2-3, 이슈 #174) ──
// 인증은 감지 설정(`/config`)과 같습니다. 값은 화면 높이에 대한 비율(0~1)이고, 범위 밖이면 400 `VALIDATION_FAILED`입니다.
// 저장한 값은 감지 설정 응답의 `device.floorLineY`로 내려갑니다. 요청 칸 이름은 그 칸과 맞춘 `[제안]`입니다(명세에 칸 이름 없음).

/** `PUT /devices/{deviceId}/calibration` 요청 본문. 지우는 요청(`null`)은 없습니다. */
export const DeviceCalibrationRequest = z.object({
  floorLineY: unitRatio,
});
export type DeviceCalibrationRequest = z.infer<typeof DeviceCalibrationRequest>;

/** `PUT /devices/{deviceId}/calibration` 응답 `200`의 `data`. 저장한 값을 그대로 돌려줍니다. `meta.serverTime`이 함께 옵니다. */
export const DeviceCalibrationResponse = z.looseObject({
  floorLineY: unitRatio,
});
export type DeviceCalibrationResponse = z.infer<typeof DeviceCalibrationResponse>;

// ── 섀도 모델 받기 `GET /devices/{deviceId}/shadow-model` (감지 앱, 기기 토큰) (명세 03 F-DET-02, 06장 3-9, 이슈 #651) ──
// 인증은 감지 설정(`/config`)과 같습니다: 토큰이 없거나 다른 기기·`token_id`가 다르면 401 `AUTH_TOKEN_INVALID`, 폐기면 401 `DEVICE_TOKEN_REVOKED`.
// 지금 설정의 `shadow.model_sha256`이 `null`이면 404 `RESOURCE_NOT_FOUND`(`[제안]`).
// - 서버가 지킬 것: 응답 헤더 `cache-control: no-store`. presigned URL, 버킷 이름, 계정 ID를 로그에 남기지 않습니다.
// - 감지 앱은 응답의 `sha256`이 받은 설정의 `modelSha256`과 같을 때만 내려받고, 받은 파일의 해시도 그 값과 같을 때만 바꿉니다.
//   실패하면 가진 모델을 계속 씁니다.

/** `GET /devices/{deviceId}/shadow-model`의 `data`. `meta.serverTime`이 함께 옵니다. */
export const DeviceShadowModelResponse = z.looseObject({
  /**
   * 비공개 객체 `models/fall-shadow/<sha256>.onnx`의 presigned GET URL(유효 5분). https만 받습니다.
   * `regex`는 JSON Schema에도 https 제한(`pattern`)이 실리게 하려는 것이고, `regex`를 더하면 빠지는 `format: uri`는 `meta`로 다시 싣습니다.
   */
  url: z.url({ protocol: /^https$/ }).regex(/^https:\/\//).meta({ format: "uri" }),
  /** 지금 설정의 모델 SHA-256. 받은 설정의 `modelSha256`과 같아야 하고, 받은 파일도 이 값과 견줍니다. */
  sha256: ShadowModelSha256,
});
export type DeviceShadowModelResponse = z.infer<typeof DeviceShadowModelResponse>;
