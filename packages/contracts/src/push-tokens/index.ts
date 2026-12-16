// 푸시 토큰 등록의 요청·응답 형식 (명세 02 F-AUTH-06, 06장 2·1, 07장 `push_tokens`, 이슈 #97 "중간발표 범위").
// `POST /push-tokens`, `PATCH`·`DELETE /push-tokens/{pushTokenId}`. 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
//
// 명세에 요청·응답의 모양이 없어 이 파일에서 정한 것(명세 반영 PR 전까지 `[제안]`):
// - 요청 필드는 `push_tokens`의 칼럼 이름을 camelCase로 옮겼습니다(`fcm_token` → `fcmToken` 등). `user_id`는 로그인한 사용자라서 싣지 않습니다.
// - `platform`: 값은 Capacitor `Capacitor.getPlatform()`의 `android`·`ios`를 대문자로 옮긴 것입니다. `web`은 푸시를 받지 못해 등록하지 않습니다.
// - 같은 `fcmToken`이 이미 있으면 그 행의 소유 사용자와 설정 값을 지금 사용자로 덮어씁니다(기기를 다른 계정이 쓰게 된 경우). 이때도 201과 같은 `pushTokenId`를 줍니다.
// - `PATCH`는 알림 권한과 "긴급" 채널의 지금 상태를 둘 다 보냅니다. 응답은 `pushTokenId`입니다.
// - `DELETE`는 요청 본문이 없고 `data`는 `null`입니다.
// - `PATCH`·`DELETE`는 로그인한 사용자의 토큰만 다룹니다. 없거나 남의 것이면 404 `RESOURCE_NOT_FOUND`입니다(있는지 알려 주지 않음).
//
// 토큰 값은 로그·오류 메시지에 남기지 않습니다(규약 10장). 로거가 `token`으로 끝나는 키를 가리므로 필드 이름을 `fcmToken`으로 둡니다.
import { z } from "zod";
import { Uuid } from "../common.js";

/** 푸시 토큰을 등록하는 기기의 운영체제. */
export const PushPlatform = z.enum(["ANDROID", "IOS"]);
export type PushPlatform = z.infer<typeof PushPlatform>;

/**
 * `POST /push-tokens` 요청 본문.
 * - `isNotificationEnabled`: 앱이 본 알림 권한 허용 여부.
 * - `isEmergencyChannelEnabled`: "긴급" 알림 채널이 켜져 있는지.
 */
export const PushTokenRegisterRequest = z.object({
  fcmToken: z.string().min(1).max(4096),
  platform: PushPlatform,
  isNotificationEnabled: z.boolean(),
  isEmergencyChannelEnabled: z.boolean(),
});
export type PushTokenRegisterRequest = z.infer<typeof PushTokenRegisterRequest>;

/** `POST /push-tokens` 응답 `201`의 `data`. 토큰 값은 되돌려 주지 않습니다. */
export const PushTokenRegisterResponse = z.object({
  pushTokenId: Uuid,
});
export type PushTokenRegisterResponse = z.infer<typeof PushTokenRegisterResponse>;

/** `PATCH /push-tokens/{pushTokenId}` 요청 본문. 앱을 열 때와 앞으로 돌아올 때 지금 상태를 보고합니다(F-AUTH-06 5번). */
export const PushTokenUpdateRequest = z.object({
  isNotificationEnabled: z.boolean(),
  isEmergencyChannelEnabled: z.boolean(),
});
export type PushTokenUpdateRequest = z.infer<typeof PushTokenUpdateRequest>;

/** `PATCH /push-tokens/{pushTokenId}` 응답 `200`의 `data`. */
export const PushTokenUpdateResponse = z.object({
  pushTokenId: Uuid,
});
export type PushTokenUpdateResponse = z.infer<typeof PushTokenUpdateResponse>;
