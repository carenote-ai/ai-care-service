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
// 넣지 않은 것: "데모 모드 허용" 전환(`PATCH /devices/{deviceId}`의 `isDemoModeAllowed`, #162),
// 감지 설정·상태·바닥 기준선(`/config`·`/state`·`/calibration`).
import { z } from "zod";
import { AppVersion, CursorQuery, DateTime, Uuid } from "../common.js";
import { DeviceStatusView } from "../data/device-status.js";
import { CameraLocation, DeviceStatus } from "../enums/index.js";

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
 * 보낸 필드만 바꿉니다. 한 필드 이상은 있어야 합니다. "데모 모드 허용" 칸은 #162가 더합니다. 응답은 `DeviceListItem`입니다.
 * "한 필드 이상" 조건은 zod `refine`이라 JSON Schema 파일에는 나오지 않습니다. 서버는 zod로 검사해 빈 본문을 400으로 답합니다.
 */
export const DeviceUpdateRequest = z
  .object({
    location: CameraLocation.optional(),
    label: DeviceLabel.optional(),
  })
  .refine((value) => value.location !== undefined || value.label !== undefined, { message: "바꿀 항목이 없습니다." });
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
