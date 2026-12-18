// 대상자 폰 등록 코드(QR)·등록·현황·연결 끊기 API의 요청·응답 형식
// (명세 02 F-AUTH-11, 06장 2-1, 07장 4-2, 05장 `RC-001`·`AD-042`, 이슈 #169).
// 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
//
// 감지 기기 등록(`devices/index.ts`, #94)과 같은 방식입니다. 명세에 필드 이름이 없어 이 파일에서 정한 이름은 명세 반영 PR 전까지 `[제안]`입니다.
// - 등록 코드 원문(`code`)은 발급 응답에 한 번만 싣습니다. 서버는 해시만 저장합니다.
// - 대상자 폰 토큰(`recipientDeviceToken`)은 등록 교환 응답에만 한 번 싣습니다. 그 밖의 어느 응답에도 토큰, 토큰 ID(`recipient_devices.token_id`), FCM 토큰을 싣지 않습니다.
// - 대상자 폰은 로그인 유지 30일 규칙을 받지 않고 관리자가 끊을 때까지 유지합니다(F-AUTH-11 3번, 보안 확인 전). 폐기한 토큰의 요청은 401 `DEVICE_TOKEN_REVOKED`입니다.
// - `GET /recipient-devices/me`는 등록 상태와 함께 진행 중인 도움 요청(`helpRequest`)과 답 없는 본인 확인(`selfCheck`)을 줍니다(#170 `[제안]`).
// - 등록 코드 유효시간은 `auth.device_code_ttl_min`을 함께 씁니다(G-88). 이 파일에는 시간 숫자를 두지 않습니다.
import { z } from "zod";
import { AppVersion, CursorQuery, DateTime, Uuid } from "../common.js";
import { IncidentStatus } from "../enums/index.js";
import { EmergencyCallResult } from "../incidents/index.js";

/** 등록 코드 원문. 서버는 base64url 43자를 만듭니다. 길이 상한은 아주 긴 값이 해시 계산까지 가지 않게 하려는 것입니다. */
export const RecipientRegistrationCodeText = z.string().min(1).max(128);

// ── 등록 코드 발급 `POST /recipients/{recipientId}/recipient-registration-codes` (관리자) ──

/** 요청 본문은 없습니다(빈 객체 또는 본문 생략). 코드는 이 대상자에게 묶입니다. */
export const RecipientRegistrationCodeCreateRequest = z.strictObject({});
export type RecipientRegistrationCodeCreateRequest = z.infer<typeof RecipientRegistrationCodeCreateRequest>;

/**
 * 발급 응답 `201`의 `data`. `code`(1회용 등록 코드 원문)는 이 응답에만 있습니다. 화면은 QR로만 보여 주고 저장하지 않습니다.
 * `expiresAt`은 DB 시각 기준 `auth.device_code_ttl_min` 뒤입니다. `serverTime`은 남은 시간을 기기 시계와 상관없이 세려고 싣습니다.
 */
export const RecipientRegistrationCodeCreateResponse = z.looseObject({
  codeId: Uuid,
  code: RecipientRegistrationCodeText,
  expiresAt: DateTime,
  serverTime: DateTime,
});
export type RecipientRegistrationCodeCreateResponse = z.infer<typeof RecipientRegistrationCodeCreateResponse>;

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
 * QR에 넣는 내용(JSON 문자열). 서버 주소와 등록 코드만 넣습니다. 대상자 이름·주소·번호는 넣지 않습니다.
 * 감지 기기 QR(`DeviceRegistrationQrPayload`)과 구별하려고 `kind`를 둡니다. care-app의 `RC-001`은 `RECIPIENT_PHONE`만 받습니다.
 * `serverUrl`은 https 출처만 받습니다. 앱이 이 주소로 등록 코드를 보내고 토큰을 받으므로 평문 http를 막습니다.
 */
export const RecipientRegistrationQrPayload = z.strictObject({
  kind: z.literal("RECIPIENT_PHONE"),
  /** API 서버의 출처(`https://호스트`). 경로(`/api/v1`)는 넣지 않습니다. */
  serverUrl: z
    .url({ protocol: /^https$/ })
    .regex(/^https:\/\/[^/?#@\s]+$/)
    .refine(isHttpsOrigin, { message: "https 출처(경로 없음)만 넣을 수 있습니다." }),
  code: RecipientRegistrationCodeText,
});
export type RecipientRegistrationQrPayload = z.infer<typeof RecipientRegistrationQrPayload>;

// ── 등록 코드 교환 `POST /recipient-devices` (대상자 폰, 인증 없음 — 등록 코드가 자격) ──

/**
 * 요청 본문 `[제안]`. 모르는 필드는 거부합니다. `fcmToken`은 알림 권한을 아직 받지 못한 폰도 등록되도록 `null`을 허용하되 필드는 빼지 않습니다.
 * 값이 있으면 `push-tokens`와 같게 1~4096자입니다. 푸시 토큰은 등록 뒤 `POST /push-tokens`로도 올릴 수 있습니다(#97과 같은 방식).
 * 코드가 이미 쓰였으면 409 `REGISTRATION_CODE_USED`, 만료됐거나 없으면 409 `REGISTRATION_CODE_EXPIRED`입니다.
 */
export const RecipientDeviceRegistrationRequest = z.strictObject({
  code: RecipientRegistrationCodeText,
  fcmToken: z.string().min(1).max(4096).nullable(),
  appVersion: AppVersion,
});
export type RecipientDeviceRegistrationRequest = z.infer<typeof RecipientDeviceRegistrationRequest>;

/**
 * 교환 응답 `201`의 `data` `[제안]`. `recipientDeviceToken`은 이 응답에만 한 번 있습니다. 서버는 `cache-control: no-store`로 답하고
 * 토큰을 로그에 남기지 않습니다. 대상자 이름·주소는 싣지 않습니다(대상자 폰에 저장하지 않음, 하지 말 것).
 */
export const RecipientDeviceRegistrationResponse = z.looseObject({
  recipientDeviceId: Uuid,
  recipientDeviceToken: z.string().min(1),
  serverTime: DateTime,
});
export type RecipientDeviceRegistrationResponse = z.infer<typeof RecipientDeviceRegistrationResponse>;

// ── 내 등록 상태 `GET /recipient-devices/me` (대상자 폰 토큰) ──

/** 대상자 폰 상태. 연결을 끊은 폰은 이 API가 아니라 401 `DEVICE_TOKEN_REVOKED`를 받으므로 응답에는 `ACTIVE`만 옵니다. */
export const RecipientDeviceStatus = z.enum(["ACTIVE", "REVOKED"]);
export type RecipientDeviceStatus = z.infer<typeof RecipientDeviceStatus>;

/**
 * `me`의 `data.helpRequest` `[제안]` (명세 03 F-DET-05 4·5번, 05 `RC-010`·`RC-011`, 이슈 #170). 이 폰의 대상자에게 진행 중인 도움 요청 하나입니다.
 * 진행 중이란 `HELP_REQUEST` 사건이 끝나지 않은 것(`ESCALATED_119`)입니다. 취소했거나 끝났으면 `helpRequest`는 `null`입니다.
 * - `cancelRemainingSec`: 취소할 수 있는 남은 초(DB 시각 기준, 올림). 취소 유예가 지났거나 119 접수가 시작됐으면 `null`.
 * - `callResult`: 119(모의) 접수 결과. 접수 행이 아직 없거나 결과 전이면 `PENDING`입니다. 앱은 `ACCEPTED`일 때만 "119에 신고했습니다"를 보입니다(F-ESC-07).
 */
export const RecipientDeviceHelpRequest = z.looseObject({
  incidentId: Uuid,
  status: IncidentStatus,
  cancelRemainingSec: z.number().int().min(0).nullable(),
  callResult: EmergencyCallResult,
});
export type RecipientDeviceHelpRequest = z.infer<typeof RecipientDeviceHelpRequest>;

/**
 * `me`의 `data.selfCheck` `[제안]` (명세 03 F-INC-12, 05 `RC-020`, 이슈 #170). 이 폰에 본인 확인(`SELF_CHECK`)을 보냈고 아직 답이 없는 낙상 사건 하나입니다.
 * 알림을 놓친 폰이 앱을 열었을 때 `RC-020`을 띄우는 데 씁니다. 사건이 끝났거나 이미 답했으면 `null`입니다. 답이 없어도 체인은 그대로 갑니다.
 */
export const RecipientDeviceSelfCheck = z.looseObject({
  incidentId: Uuid,
  requestedAt: DateTime,
});
export type RecipientDeviceSelfCheck = z.infer<typeof RecipientDeviceSelfCheck>;

/** `me`의 `data`. 진행 중인 도움 요청과 본인 확인이 없으면 각각 `null`입니다(필드는 항상 있음). */
export const RecipientDeviceMeResponse = z.looseObject({
  recipientDeviceId: Uuid,
  status: z.literal("ACTIVE"),
  registeredAt: DateTime,
  serverTime: DateTime,
  helpRequest: RecipientDeviceHelpRequest.nullable(),
  selfCheck: RecipientDeviceSelfCheck.nullable(),
});
export type RecipientDeviceMeResponse = z.infer<typeof RecipientDeviceMeResponse>;

// ── 등록 현황 `GET /recipients/{recipientId}/recipient-devices` (관리자) ──

export const RecipientDeviceListQuery = CursorQuery;
export type RecipientDeviceListQuery = z.infer<typeof RecipientDeviceListQuery>;

/** 대상자 폰 한 대. 토큰·토큰 ID·FCM 토큰은 없습니다. 마지막 접속 시각은 서버가 요청을 받을 때 DB 시각으로 적습니다. */
export const RecipientDeviceListItem = z.looseObject({
  id: Uuid,
  recipientId: Uuid,
  status: RecipientDeviceStatus,
  registeredAt: DateTime,
  /** 연결을 끊은 시각. 끊기 전이면 `null` */
  revokedAt: DateTime.nullable(),
  appVersion: z.string(),
  lastSeenAt: DateTime.nullable(),
});
export type RecipientDeviceListItem = z.infer<typeof RecipientDeviceListItem>;

// ── 등록 코드 상태 (관리자 화면의 대기 표시용) ──
// `AD-042` 대상자 폰 탭은 코드를 만든 뒤 등록 현황 목록을 다시 불러 등록 여부를 봅니다. 코드 상태를 따로 조회하는 API는 더하지 않습니다.

// ── 연결 끊기 `POST /recipient-devices/{recipientDeviceId}/revocation` (관리자) ──

/**
 * 끊기 응답 `200`의 `data`. 이후 그 폰 토큰의 요청은 401 `DEVICE_TOKEN_REVOKED`입니다.
 * 이미 끊은 폰에 다시 불러도 처음 끊은 시각을 그대로 돌려줍니다(감사 로그는 처음 한 번).
 */
export const RecipientDeviceRevocationResponse = z.looseObject({
  id: Uuid,
  status: z.literal("REVOKED"),
  revokedAt: DateTime,
});
export type RecipientDeviceRevocationResponse = z.infer<typeof RecipientDeviceRevocationResponse>;
