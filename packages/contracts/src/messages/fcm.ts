// FCM 데이터 메시지의 키 (명세 6장 6). FCM 데이터 값은 모두 문자열입니다.
// 이름·주소·점수·건강정보는 싣지 않습니다. `title`, `body`도 싣지 않고 앱이 채널별 고정 문구를 띄웁니다.
import { z } from "zod";
import { NotificationChannel, NotificationType } from "../enums/index.js";
import { Uuid } from "../common.js";

/** 감지 앱에 보내는 지시. 내용은 감지 앱이 `GET /devices/{deviceId}/state`로 받아 옵니다. */
export const FcmCommand = z.enum(["CHECK_STATE"]);
export type FcmCommand = z.infer<typeof FcmCommand>;

/** 담당자·보호자 앱과 대상자 폰이 받는 알림 데이터. */
export const FcmNotificationData = z.looseObject({
  notificationId: Uuid,
  type: NotificationType,
  channel: NotificationChannel,
  /** 도착 보고용 토큰(그 알림 1건 전용). 로그인 전 긴급 띠 조회에도 씁니다. 대상자 폰에는 싣지 않습니다. */
  ackToken: z.string().optional(),
  incidentId: Uuid.optional(),
  reportId: Uuid.optional(),
  visitLogId: Uuid.optional(),
  /** 긴급 푸시에도 싣습니다(회의1202 23번, 보안 확인 전). */
  recipientId: Uuid.optional(),
});
export type FcmNotificationData = z.infer<typeof FcmNotificationData>;

/** 감지 앱의 WebSocket이 끊겼을 때의 보조 전달. 토큰을 싣지 않습니다. */
export const FcmDeviceCommandData = z.looseObject({ command: FcmCommand });
export type FcmDeviceCommandData = z.infer<typeof FcmDeviceCommandData>;

/** FCM 데이터에 쓰는 키 이름. */
export const FCM_DATA_KEYS = [
  "notificationId",
  "type",
  "channel",
  "ackToken",
  "incidentId",
  "reportId",
  "visitLogId",
  "recipientId",
  "command",
] as const;
