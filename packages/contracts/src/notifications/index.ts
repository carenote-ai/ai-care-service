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
//
// 관리자 발송 실패 이력(`GET /notifications?status=FAILED`, 명세 02 F-ADM-02, 05장 9 `AD-062`, 이슈 #137)의 쿼리와 한 줄도 이 파일에 둡니다.
// 명세 06장이 모양을 정하지 않아 이 파일에서 정한 `[제안]`입니다. 내 알림함(`GET /notifications`, F-NTF-04, 이슈 #180)의 쿼리와 한 줄도 이 파일 맨 아래에 둡니다.
import { z } from "zod";
import { CursorQuery, DateTime, Uuid } from "../common.js";
import { NotificationChannel, NotificationType, Role } from "../enums/index.js";
import { Step } from "../messages/sqs.js";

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

// ── 알림 문구 조회 `GET /notifications/{notificationId}` (F-NTF-02, 이슈 #102) ──

/**
 * 알림 1건의 문구와 눌렀을 때 열 대상. 받는 사람 본인만 부릅니다. 필드 이름은 명세 06장이 모양을 정하지 않아 이 파일에서 정한 `[제안]`입니다.
 * - `title`·`body`: 서버의 고정 템플릿 문구입니다. 대상자 성명이 들어 있을 수 있어 앱은 저장하지 않습니다.
 * - `step`: 체인 단계 알림만 1·2, 그 밖은 `null`.
 * - `incidentId`·`reportId`·`visitLogId`·`recipientId`: 그 알림에 없는 대상은 `null`.
 */
export const NotificationContentResponse = z.looseObject({
  notificationId: Uuid,
  type: NotificationType,
  channel: NotificationChannel,
  step: Step.nullable(),
  incidentId: Uuid.nullable(),
  reportId: Uuid.nullable(),
  visitLogId: Uuid.nullable(),
  recipientId: Uuid.nullable(),
  title: z.string(),
  body: z.string(),
  createdAt: DateTime,
});
export type NotificationContentResponse = z.infer<typeof NotificationContentResponse>;

// ── 관리자: 발송 실패 이력 `GET /notifications?status=FAILED` (F-ADM-02, `AD-062`) ──

/**
 * 발송 실패 이력 쿼리. 관리자(AD)만 부르고 `status=FAILED`가 있어야 합니다. 실패가 기록된 시각의 최신순이고 커서 방식입니다.
 * `status`가 없는 호출은 내 알림함(`NotificationInboxQuery`)입니다. 같은 경로라서 라우터는 `status`가 있으면 이 형식, 없으면 알림함 형식으로 읽습니다.
 */
export const FailedNotificationListQuery = CursorQuery.extend({
  status: z.literal("FAILED"),
});
export type FailedNotificationListQuery = z.output<typeof FailedNotificationListQuery>;

/**
 * DLQ 처리 결과(`notifications.dlq_result`, 07장 4-5, 부록 B 177번): `ADVANCED`(다음 단계로 넘김), `ALREADY_ADVANCED`(이미 진행돼 넘기지 않음),
 * `STALE_HELD`(늦은 메시지라 넘기지 않음). DLQ 처리기가 채웁니다(#106).
 * 같은 값이 `packages/shared/src/db/schema/values.ts`의 `DlqResult`에도 있습니다. 한쪽을 바꾸면 다른 쪽도 함께 바꿉니다(한 곳으로 모으는 것은 후속 작업).
 */
export const DlqResult = z.enum(["ADVANCED", "ALREADY_ADVANCED", "STALE_HELD"]);
export type DlqResult = z.infer<typeof DlqResult>;

/**
 * 발송 실패 이력 `data[]`의 한 줄(05장 9 `AD-062`: 시각, 사건, 단계, 수신자, 실패 사유, 재시도 횟수, DLQ 처리 결과).
 * 알림 제목·본문, 전화번호, 푸시 토큰은 싣지 않습니다. 수신자는 이름과 역할만입니다.
 */
export const FailedNotificationListItem = z.looseObject({
  id: Uuid,
  /** 실패가 기록된 시각(`notification_events`의 `FAILED`). 이력이 없으면 알림 행을 마지막으로 고친 시각입니다. */
  failedAt: DateTime,
  type: NotificationType,
  channel: NotificationChannel,
  /** 딸린 사건. 사건 알림이 아니면 `null` */
  incident: z.looseObject({ id: Uuid, displayNo: z.string(), isTest: z.boolean() }).nullable(),
  /** 체인 단계(1·2). 보호자·일반 알림은 `null` */
  step: Step.nullable(),
  /** 수신자. 대상자 폰으로 보낸 알림은 `null` */
  receiver: z.looseObject({ id: Uuid, name: z.string(), role: Role }).nullable(),
  /** 실패 사유 코드. 개인정보·토큰을 넣지 않습니다. */
  failReason: z.string().nullable(),
  retryCount: z.number().int().nonnegative(),
  dlqResult: DlqResult.nullable(),
});
export type FailedNotificationListItem = z.infer<typeof FailedNotificationListItem>;

// ── 내 알림함 `GET /notifications` (F-NTF-04, `CM-050`, 이슈 #180) ──

/**
 * 내 알림함 쿼리(`status` 없음). 커서 방식, 최신순입니다. 명세 05장 `CM-050`의 긴급·일반 탭은 `channel`로 거릅니다(없으면 전체).
 * 모양은 명세 06장이 정하지 않아 이 파일에서 정한 `[제안]`입니다.
 */
export const NotificationInboxQuery = CursorQuery.extend({
  channel: NotificationChannel.optional(),
});
export type NotificationInboxQuery = z.output<typeof NotificationInboxQuery>;

/**
 * 내 알림함 `data[]`의 한 줄(05장 `CM-050`: 제목, 본문, 시각, 읽음 여부, 긴급·일반, 눌렀을 때 열 대상). `[제안]`
 * - 받는 사람 본인의 알림 중 이미 보낸 것(`SENT`·`DELIVERED`·`READ`·`ACTED`)만 나옵니다. 보내기 전(`QUEUED`)·실패(`FAILED`)는 나오지 않습니다.
 * - `isRead`: `READ`·`ACTED`면 `true`. 홈 요약의 `unreadNotifications`(`SENT`·`DELIVERED`)와 같은 기준입니다.
 * - `title`·`body`: 서버의 고정 템플릿 문구로, 대상자 성명이 들어 있을 수 있어 앱은 저장하지 않습니다(`NotificationContentResponse`와 같음).
 * - `incidentId`·`reportId`·`visitLogId`·`recipientId`: 눌렀을 때 화면을 열 대상. 없는 대상은 `null`. 화면은 05장 12의 알림 종류별 표를 따릅니다.
 */
export const NotificationInboxItem = z.looseObject({
  id: Uuid,
  type: NotificationType,
  channel: NotificationChannel,
  step: Step.nullable(),
  incidentId: Uuid.nullable(),
  reportId: Uuid.nullable(),
  visitLogId: Uuid.nullable(),
  recipientId: Uuid.nullable(),
  title: z.string(),
  body: z.string(),
  createdAt: DateTime,
  isRead: z.boolean(),
});
export type NotificationInboxItem = z.infer<typeof NotificationInboxItem>;
