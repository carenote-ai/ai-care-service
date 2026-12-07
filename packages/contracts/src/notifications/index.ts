// 도착·열람 보고와 로그인 전 긴급 띠의 요청·응답 형식 (명세 03 F-NTF-03, 02 F-AUTH-04, 06장 3-3, 이슈 #126).
// `POST /notifications/{notificationId}/events`, `GET /incidents/{incidentId}/emergency-band`. 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
//
// 명세 06장 3-3의 예시를 그대로 옮겼습니다. 명세에 모양이 없어 이 파일에서 정한 것(명세 반영 PR 전까지 `[제안]`):
// - 응답 `status`는 서버가 기록한 알림 상태가 아니라 앱이 보고한 값(`DELIVERED`·`READ`)입니다. 알림 상태는 뒤로 가지 않아서(`READ` 뒤의 `DELIVERED`는 상태를 바꾸지 않음)
//   서버의 현재 상태를 돌려주면 앱이 보고한 값과 달라질 수 있습니다. 앱은 `incident.isActive`만 씁니다.
// - 사건에 딸리지 않은 알림(일반 알림 등)의 응답은 `incident`가 `null`입니다.
// - 긴급 띠의 `maskedName` 가리는 방식: 첫 글자와 마지막 글자만 두고 가운데를 `○`로 바꿉니다("김○순", 두 글자는 "김○").
//
// `ackToken`은 `DELIVERED` 보고(요청 본문)와 긴급 띠 조회(요청 헤더 `X-Ack-Token`, `HEADERS.ACK_TOKEN`)에만 씁니다. `READ`는 로그인 토큰으로만 받습니다.
// 긴급 띠 조회의 `ackToken`은 주소와 쿼리에 싣지 않습니다(부록 B 190번, 보안 확인 전).
import { z } from "zod";
import { DateTime, Uuid } from "../common.js";

/** 앱이 보고하는 상태. `ACTED`는 조치 API가 기록합니다(06장 3-3). */
export const NotificationEventStatus = z.enum(["DELIVERED", "READ"]);
export type NotificationEventStatus = z.infer<typeof NotificationEventStatus>;

/**
 * `POST /notifications/{notificationId}/events` 요청 본문.
 * - `occurredAt`: 앱이 도착·열람을 본 시각. 기기 시계를 믿지 않으므로 서버는 기록만 하고 마감 판단에 쓰지 않습니다.
 * - `ackToken`: 로그인 토큰이 없을 때(앱이 꺼진 상태의 도착 보고)만 싣습니다. 로그인 토큰이 있으면 생략합니다.
 *   `ackToken`만으로는 `DELIVERED`만 보고할 수 있고, `READ`를 `ackToken`으로 보내면 거부됩니다.
 */
export const NotificationEventRequest = z.object({
  status: NotificationEventStatus,
  occurredAt: DateTime,
  ackToken: z.string().min(1).optional(),
});
export type NotificationEventRequest = z.infer<typeof NotificationEventRequest>;

/** 보고한 알림이 딸린 사건. `isActive`가 `false`이면 앱은 알림을 띄우지 않습니다(F-NTF-02 9번). */
export const NotificationEventIncident = z.object({
  id: Uuid,
  isActive: z.boolean(),
});
export type NotificationEventIncident = z.infer<typeof NotificationEventIncident>;

/** `POST /notifications/{notificationId}/events` 응답 `200`의 `data`. */
export const NotificationEventResponse = z.object({
  notificationId: Uuid,
  status: NotificationEventStatus,
  incident: NotificationEventIncident.nullable(),
});
export type NotificationEventResponse = z.infer<typeof NotificationEventResponse>;

/**
 * `GET /incidents/{incidentId}/emergency-band` 응답 `200`의 `data`. 요청 헤더 `X-Ack-Token`으로 인증합니다.
 * 가린 이름과 사건 시각만 있습니다. 사건이 끝났으면 409 `INCIDENT_ALREADY_CLOSED`입니다(보안 확인 전).
 */
export const EmergencyBandResponse = z.object({
  maskedName: z.string().min(1),
  detectedAt: DateTime,
});
export type EmergencyBandResponse = z.infer<typeof EmergencyBandResponse>;
