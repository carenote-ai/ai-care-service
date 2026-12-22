// 사건 조회 API의 요청·응답 형식 (명세 03 F-INC-02·F-INC-05, 06장 3-4, 이슈 #130).
// `GET /incidents`(목록), `GET /incidents/{incidentId}`(상세), `GET /incidents/{incidentId}/clips`(직전 10초 좌표),
// `POST /incidents/{incidentId}/contact-view-extensions`(조치 뒤 열람 연장), `POST /incidents/{incidentId}/actions`(조치 기록, F-INC-03, 이슈 #108),
// `POST /incidents/{incidentId}/state-confirmations`("상태 확인됨", F-ESC-10, 이슈 #129),
// `POST /incidents/{incidentId}/reopenings`(오탐으로 끝낸 사건 다시 열기, F-INC-09, 이슈 #179).
// 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
//
// 필드 이름은 담당자 앱의 로컬 타입(`apps/care-app/src/api/types.ts`의 `IncidentDetail`·`IncidentListItem`·`IncidentListQuery`)을 그대로 옮겼습니다.
// 명세 06장이 모양을 정하지 않아 이 파일에서 정한 것(명세 반영 PR 전까지 `[제안]`):
// - 목록의 쿼리 이름과 한 줄의 모양(PR #259 "명세에 없는 가정"), `meta.nextCursor`.
// - `myPermissions.call119Until`: 오탐으로 끝난 사건에서 다른 1·2차 담당자가 "119 신고"를 누를 수 있는 마지막 시각(`incident.reopen_window_min`, PR #250).
// - `GET /incidents/{incidentId}/clips`의 응답과 보존 기간이 지난 표시(`isExpired`). 명세는 "보존 기간이 지났습니다" 문구만 정했고 오류 코드를 정하지 않았습니다.
// - 열람 연장의 응답(`contactViewUntil`, `extendCount`).
// - 상세의 `close.closedAt`·`close.closedBy`, `outcome`(결과 분류 `IncidentOutcome`), `falseAlarmReason`(오탐 사유, F-INC-04, #676).
// - 결과 분류 `PUT /incidents/{incidentId}/outcome`(F-INC-04, #676)의 요청·응답, 받는 사건 상태, 409 `INCIDENT_NOT_CLOSED`.
//   오탐인데 사유가 `null`인 요청을 받는 것, 응답을 사건 상세로 주는 것, 오류 코드는 명세 06장에 없어 `[제안]`입니다.
// - 조치 요청·응답의 모양은 담당자 앱의 로컬 타입(`apps/care-app/src/api/types.ts`의 `ActionRequest`·`ActionResponse`)을 그대로 옮겼습니다(PR #250).
//   `clientRequestId`의 모양(1~64자 문자열), 119 신고에서 `closeMethod`를 보내지 않는 규칙, 409의 `details.status`는 이 파일에서 정한 `[제안]`입니다.
//
// - `mockFall`(관리자 모의 낙상의 표시)은 관리자 응답에만 싣는 선택 키입니다(06장 3-11, 이슈 #415). 관리자의 사건 목록·상세 API는 #137이 엽니다.
//
// 관리자 화면(`AD-060`·`AD-061`, 명세 02 F-ADM-02, 03 F-ESC-07, 이슈 #137)이 쓰는 형식도 이 파일에 둡니다:
// - 목록 쿼리의 `nextPhase`("다음 동작" 필터, 05장 9 `AD-060`).
// - `GET /emergency-calls`(모의 119 접수 내역)의 쿼리·한 줄, `GET /emergency-calls/{emergencyCallId}`(신고 내용)의 응답.
//   명세 06장 2는 `GET /emergency-calls`만 두었습니다. 신고 내용(이름·주소)은 줄을 누를 때만 보이고 조회마다 감사 로그를 남겨야 해서(01장 3, S13)
//   목록에 싣지 않고 한 건 조회로 나눴습니다. 경로와 모양은 명세 반영 PR 전까지 `[제안]`입니다.
// - 타임라인(`GET /incidents/{incidentId}/timeline`)의 한 줄은 `data/monitoring.ts`의 `TimelineEntry`(06장 8-6)를 그대로 씁니다.
//   메모 줄은 `kind` `NOTE`, `source` `INPUT`, `detail` `{ text }`(06장 8-6의 예)입니다. 메모 추가 `POST /incidents/{incidentId}/timeline-notes`(#178)의
//   요청(`text`, `notedAt`)·응답과 글자 수 500자는 명세 06장이 정하지 않아 `[제안]`입니다.
//
// - 다시 열기(F-INC-09, #179): 응답(`incidentId`, `reopenedFromId`), 상세의 `myPermissions.reopenUntil`("오탐 취소"를 누를 수 있는 마지막 시각)과
//   `reopenedFromId`(새 사건에서 원래 사건으로 가는 연결), 원래 사건의 `close.linkedIncidentId`에 새 사건을 싣는 것. 명세 06장은 경로와
//   "새 사건 ID"만 정했고 응답·상세의 모양을 정하지 않아 `[제안]`입니다. 요청은 본문이 없습니다.
//
// 넣지 않은 것: 보호자·관리자의 상세(06장 3-4 "보호자가 부르면 …").
// 건강정보(기저질환 등)는 어떤 응답에도 싣지 않습니다(허용 목록에 없음). 목록 응답에는 상세 주소와 전화번호를 싣지 않습니다.
import { z } from "zod";
import { CursorQuery, DateTime, Uuid } from "../common.js";
import {
  ActionType,
  CameraLocation,
  CloseMethod,
  EmergencyCallTrigger,
  EscalationMode,
  EscalationPhase,
  FalseAlarmReason,
  IncidentOutcome,
  IncidentStatus,
  IncidentType,
  LyingRule,
  PostureSummary,
  RecheckResult,
  ReportStatus,
} from "../enums/index.js";
import { checkClipLandmarkSize, SkeletonClip } from "../messages/skeleton.js";
import { IncidentMockFall } from "../mock-falls/index.js";
import { Step } from "../messages/sqs.js";
import { TimelineEntry } from "../data/monitoring.js";

/** 사건 상세가 여는 화면: `RESPONSE`는 `ST-020`(사건 대응), `RECORD`는 `ST-031`(사건 기록). 판단은 서버가 하고 앱의 시계는 화면을 바꾸는 데만 씁니다. */
export const IncidentView = z.enum(["RESPONSE", "RECORD"]);
export type IncidentView = z.infer<typeof IncidentView>;

/** 사건에 잡힌 카메라. `isTracking`은 지금 그 카메라에 좌표가 잡히는지입니다(F-INC-02 2번, G-63). */
export const IncidentCamera = z.looseObject({
  deviceId: Uuid,
  label: z.string(),
  location: CameraLocation,
  isTracking: z.boolean(),
});
export type IncidentCamera = z.infer<typeof IncidentCamera>;

// ── 목록 `GET /incidents` (F-INC-05) ──

/**
 * `status`는 `status=A&status=B`처럼 여러 번 보냅니다. 하나만 보내도 받습니다.
 * 보낸 상태 가운데 하나라도 맞는 사건이 나오고, 없으면 모든 상태입니다.
 */
const StatusFilter = z.union([IncidentStatus, z.array(IncidentStatus).min(1).max(IncidentStatus.options.length)]).transform((value) => (Array.isArray(value) ? value : [value]));

/**
 * 목록 쿼리. 담당자는 배정된 대상자의 사건만, 관리자는 자기 기관(기관이 없는 관리자는 전체)의 사건이 나옵니다(F-ADM-02, #137).
 * 커서 방식이라 오프셋은 없습니다(`cursor`는 앞 쪽 응답의 `meta.nextCursor`, `limit` 기본 20·최대 100).
 * `from` 이상 `to` 미만은 감지 시각(`detectedAt`) 기준이고 오프셋을 붙인 ISO 8601입니다.
 * `isTest`를 보내지 않으면 테스트 사건도 넣습니다(명세 06장 1).
 */
export const IncidentListQuery = CursorQuery.extend({
  status: StatusFilter.optional(),
  type: IncidentType.optional(),
  from: DateTime.optional(),
  to: DateTime.optional(),
  recipientId: Uuid.optional(),
  /** 다음 동작(`incidents.timer_phase`)이 이 값인 사건만. 관리자 사건 모니터(`AD-060`)의 "다음 동작" 필터입니다(#137, `[제안]`). */
  nextPhase: EscalationPhase.optional(),
  isTest: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
}).superRefine((query, ctx) => {
  if (query.from !== undefined && query.to !== undefined && Date.parse(query.from) >= Date.parse(query.to)) {
    ctx.addIssue({ code: "custom", path: ["to"], message: "`to`는 `from`보다 뒤여야 합니다." });
  }
});
export type IncidentListQuery = z.output<typeof IncidentListQuery>;
export type IncidentListQueryInput = z.input<typeof IncidentListQuery>;

/** 목록 한 줄의 호출한 사람 기준 열람 범위. 상세의 `myPermissions`에서 `view`·`contactViewUntil`만 가져왔고, 같은 판단으로 정합니다. */
export const IncidentListPermissions = z.looseObject({
  view: IncidentView,
  /** 대응 중일 때 주소가 보이는 마지막 시각. 아니면 `null`. 열람을 연장한 본인에게는 연장한 시각입니다. */
  contactViewUntil: DateTime.nullable(),
});
export type IncidentListPermissions = z.infer<typeof IncidentListPermissions>;

/**
 * 목록 `data[]`의 한 줄. 사건 상세(06장 3-4)의 필드 이름을 썼고, 상세 주소·전화번호·건강정보는 싣지 않습니다.
 * 순서는 진행 중(긴급 창과 같은 순서) → 대응 중 → 지난 사건(감지 최신순)입니다. 쪽 사이에 사건이 생기거나 끝나도 같은 줄이 두 번 나오거나 빠지지 않습니다.
 */
export const IncidentListItem = z.looseObject({
  id: Uuid,
  displayNo: z.string(),
  type: IncidentType,
  status: IncidentStatus,
  isTest: z.boolean(),
  detectedAt: DateTime,
  recipient: z.looseObject({ id: Uuid, name: z.string() }),
  cameras: z.array(IncidentCamera),
  chain: z.looseObject({ step: Step.nullable(), timer: EscalationPhase.nullable(), dueAt: DateTime.nullable() }),
  /** 조치. 조치 전이면 `null` */
  action: z.looseObject({ actionType: ActionType, actedAt: DateTime }).nullable(),
  /** 결과 분류. 분류 전이면 `null` */
  outcome: IncidentOutcome.nullable(),
  /** 119(모의) 접수 기록의 사유와 접수 여부. 접수 기록이 없으면 `null`. 사건이 끝난 뒤에도 그대로 줍니다(자동 119 뒤 현장 대응한 사건의 119 표시). */
  emergencyCall: z.looseObject({ trigger: EmergencyCallTrigger, isAccepted: z.boolean() }).nullable(),
  /** 종료 수단. 끝나지 않았으면 `null`. 사건 상세 `close.closeMethod`와 같은 값입니다. `NEW_INCIDENT`이면 목록(`ST-030`)이 상태 칸에 "새 사건으로 이어짐"을 보입니다(#401, 부록 B 357번 `[제안]`). */
  closeMethod: CloseMethod.nullable(),
  myPermissions: IncidentListPermissions,
  /** 관리자 모의 낙상(F-ADM-05)의 각본과 누른 관리자. 관리자에게 주는 목록에만 키가 있고(모의 사건이 아니면 `null`), 담당자·보호자 응답에는 키가 없습니다(06장 3-11). */
  mockFall: IncidentMockFall.nullable().optional(),
});
export type IncidentListItem = z.infer<typeof IncidentListItem>;

// ── 상세 `GET /incidents/{incidentId}` (F-INC-02, 담당자) ──

/**
 * 호출한 사람의 권한.
 * - `canAct`: 1·2차이고 조치할 수 있는 상태일 때만 참. 대응 중에도 1·2차는 참이지만 서버는 119 신고만 받습니다(#108).
 * - `canExtendLive`: 이 이슈에서는 자리만 두고 거짓입니다. 값은 #182가 채웁니다.
 * - `view`·`contactViewUntil`: 위 `IncidentListPermissions`와 같습니다.
 * - `canExtendContactView`: 끝나기 10분 전부터 조치한 본인에게만 참입니다.
 * - `call119Until`: 오탐으로 끝난 사건에서 다른 1·2차 담당자가 119 신고를 누를 수 있는 마지막 시각. 아니면 `null`.
 * - `reopenUntil`: 오탐으로 끝난 사건에서 1·2차 담당자(오탐을 누른 본인 포함)가 "오탐 취소"(F-INC-09)를 누를 수 있는 마지막 시각
 *   (오탐 조치 시각 + `incident.reopen_window_min`). 이미 다시 열었거나 시간이 지났거나 오탐으로 끝난 사건이 아니면 `null`입니다.
 *   그 대상자에게 진행 중인 사건이 있는지는 보지 않습니다(누르면 서버가 409로 답함). 옛 서버의 응답도 읽도록 선택으로 두고, 키가 없으면 `null`처럼 다룹니다.
 */
export const IncidentMyPermissions = z.looseObject({
  canAct: z.boolean(),
  canExtendLive: z.boolean(),
  view: IncidentView,
  contactViewUntil: DateTime.nullable(),
  canExtendContactView: z.boolean(),
  call119Until: DateTime.nullable(),
  reopenUntil: DateTime.nullable().optional(),
});
export type IncidentMyPermissions = z.infer<typeof IncidentMyPermissions>;

/**
 * 상세의 대상자. `addressDetail`·`phone`·`addressError`는 주소를 열 수 있을 때만 응답에 있습니다(진행 중인 사건의 배정된 담당자,
 * 대응 중인 1·2차 담당자, 연장한 시간의 본인). 그 밖에는 키가 없습니다. 화면이 가리는 것이 아니라 응답에 없는 값입니다(06장 3-4).
 * 주소를 풀지 못하면 `addressDetail`은 `null`이고 `addressError`가 참입니다.
 */
export const IncidentDetailRecipient = z.looseObject({
  id: Uuid,
  name: z.string(),
  age: z.number().int().nonnegative(),
  gender: z.string(),
  addressRegion: z.string(),
  addressDetail: z.string().nullable().optional(),
  addressError: z.boolean().optional(),
  phone: z.string().nullable().optional(),
});
export type IncidentDetailRecipient = z.infer<typeof IncidentDetailRecipient>;

/** 조치. 같은 사건에 조치가 여럿이면(예: 현장 대응 뒤 119 신고) 가장 나중 것입니다. */
export const IncidentActionSummary = z.looseObject({
  id: Uuid,
  actionType: ActionType,
  actedBy: Uuid,
  /** 화면의 "○○님이 14:34에 조치했습니다"에 쓰는 조치한 담당자의 이름 */
  actedByName: z.string().nullable(),
  actedAt: DateTime,
});
export type IncidentActionSummary = z.infer<typeof IncidentActionSummary>;

/**
 * 119(모의) 접수 기록. 접수 기록이 없으면 상세의 `emergencyCall`이 `null`입니다.
 * 사건이 `RESOLVED` 등으로 끝난 뒤에도 접수 기록이 있으면 그대로 줍니다. `trigger`는 신고 사유이고, `MANUAL`은 담당자의 "119 신고", 그 밖은 자동 신고입니다.
 */
export const IncidentEmergencyCall = z.looseObject({
  trigger: EmergencyCallTrigger,
  isAccepted: z.boolean(),
  acceptedAt: DateTime.nullable(),
});
export type IncidentEmergencyCall = z.infer<typeof IncidentEmergencyCall>;

/** 끝난 사건의 종료 수단, 끝낸 사람, 이어진 새 사건. 끝나지 않았으면 상세의 `close`가 `null`입니다. */
export const IncidentClose = z.looseObject({
  closeMethod: CloseMethod.nullable(),
  closedAt: DateTime,
  closedBy: Uuid.nullable(),
  /**
   * 이어진 새 사건 ID. 회복 확인 대기 중 새 사건으로 이어지며 끝났으면 `incidents.next_incident_id`,
   * 오탐 취소(F-INC-09)로 다시 열었으면 그 새 사건(`reopened_from_id`가 이 사건인 사건)입니다. 없으면 `null`.
   */
  linkedIncidentId: Uuid.nullable(),
});
export type IncidentClose = z.infer<typeof IncidentClose>;

/** 1·2차 담당자의 이름. 1·2차가 아닌 배정 담당자도 누가 1·2차인지 볼 수 있게 줍니다(G-64). */
export const IncidentAssignee = z.looseObject({
  order: Step,
  name: z.string(),
});
export type IncidentAssignee = z.infer<typeof IncidentAssignee>;

/**
 * 사건 상세 `data` (담당자용). 건강정보는 싣지 않습니다.
 * `lying`은 누움 사건의 기준과 시작 시각(`incidents.features`의 `lyingRule`·`lyingSince`), 아니면 `null`입니다.
 * `lateBySec`은 늦게 온 기록일 때만, `resumedAt`은 복구 뒤 이어 간 사건일 때만 값이 있고 그 밖에는 `null`입니다(`ST-020`의 띠 표시).
 * `myNotification`은 호출한 담당자 본인의 체인 알림(`id`, `step`)이고, 알림을 받지 않았으면 `null`입니다.
 * `chain.observation.isRealtimeOk`는 실시간 좌표 경로가 살아 있는지, `postureSummary`는 감지 폰이 보낸 자세 요약입니다(F-ESC-11).
 */
export const IncidentDetail = z.looseObject({
  id: Uuid,
  displayNo: z.string(),
  type: IncidentType,
  status: IncidentStatus,
  escalationMode: EscalationMode,
  isTest: z.boolean(),
  detectedAt: DateTime,
  recipient: IncidentDetailRecipient,
  cameras: z.array(IncidentCamera),
  detection: z.looseObject({
    /** 도움 요청 사건은 점수가 없어 `null`("도움 요청 버튼"으로 표시) */
    score: z.number().int().nullable(),
    verification: z.string().nullable(),
    features: z.record(z.string(), z.union([z.number(), z.boolean()])),
  }),
  chain: z.looseObject({
    step: Step.nullable(),
    timer: EscalationPhase.nullable(),
    dueAt: DateTime.nullable(),
    recheckResult: RecheckResult.nullable(),
    observation: z.looseObject({ isRealtimeOk: z.boolean(), postureSummary: PostureSummary.nullable() }),
  }),
  guardian: z.looseObject({ isAlertEnabled: z.boolean(), readAt: DateTime.nullable() }),
  live: z.looseObject({ expiresAt: DateTime.nullable(), isVideoAvailable: z.boolean() }).nullable(),
  action: IncidentActionSummary.nullable(),
  /** 결과 분류. 분류 전이면 `null` */
  outcome: IncidentOutcome.nullable(),
  /**
   * 오탐 사유(`incidents.false_alarm_reason`, F-INC-04). `outcome`이 `FALSE_ALARM`이고 사유를 골랐을 때만 값이 있고 그 밖에는 `null`입니다.
   * 서버는 #160부터 항상 싣습니다. 옛 서버의 응답도 읽도록 선택으로 두고, 키가 없으면 `null`처럼 다룹니다(회의1202 14번).
   */
  falseAlarmReason: FalseAlarmReason.nullable().optional(),
  close: IncidentClose.nullable(),
  emergencyCall: IncidentEmergencyCall.nullable(),
  lateBySec: z.number().int().nonnegative().nullable(),
  resumedAt: DateTime.nullable(),
  /**
   * 회복 확인 대기(`RECOVERY_PENDING`)가 된 까닭과 시각입니다. 그 밖의 상태면 `null`입니다(`ST-020`의 띠 문구, 06장 3-4).
   * `MOVEMENT`는 움직임이 다시 확인됨(F-ESC-05), `STAFF_CONFIRMED`는 담당자의 "상태 확인됨"(F-ESC-10)입니다.
   * 옛 서버의 응답도 읽도록 선택으로 두고, 키가 없으면 `null`처럼 다룹니다.
   */
  recovery: z.looseObject({ by: z.enum(["MOVEMENT", "STAFF_CONFIRMED"]), at: DateTime }).nullable().optional(),
  assignees: z.array(IncidentAssignee),
  lying: z.looseObject({ rule: LyingRule, since: DateTime }).nullable(),
  /** 사건 보고서. 없으면 `null` */
  report: z.looseObject({ id: Uuid, status: ReportStatus }).nullable(),
  /**
   * 이 사건에서 호출한 담당자에게 간 체인 알림(`step`이 1 또는 2) 가운데 가장 최근 것. 없으면 `null`입니다.
   * 푸시 없이 앱 안에서 사건을 연 담당자가 `ST-020`에서 열람(`READ`)을 보고할 알림 ID로 씁니다(F-NTF-03).
   */
  myNotification: z.looseObject({ id: Uuid, step: Step }).nullable(),
  myPermissions: IncidentMyPermissions,
  /**
   * 오탐 취소(F-INC-09)로 만든 사건이면 원래 사건 ID(`incidents.reopened_from_id`), 아니면 `null`입니다.
   * 옛 서버의 응답도 읽도록 선택으로 두고, 키가 없으면 `null`처럼 다룹니다.
   */
  reopenedFromId: Uuid.nullable().optional(),
  /** 관리자 모의 낙상(F-ADM-05)의 각본과 누른 관리자. 관리자에게 주는 상세에만 키가 있고(모의 사건이 아니면 `null`), 담당자·보호자 응답에는 키가 없습니다(06장 3-11). */
  mockFall: IncidentMockFall.nullable().optional(),
});
export type IncidentDetail = z.infer<typeof IncidentDetail>;

// ── 직전 10초 좌표 `GET /incidents/{incidentId}/clips` (F-INC-02 3번) ──

/**
 * 카메라 한 대의 직전 10초 좌표. `SkeletonClip`(감지 앱이 올린 형식)에 어느 카메라인지와 그 카메라가 사건을 감지했는지를 더했습니다.
 * 영상이 아니라 좌표입니다. `isDetected`는 이 사건을 감지한 카메라이면 참입니다(명세 7장 `incident_devices`).
 */
export const IncidentClip = z
  .looseObject({
    ...SkeletonClip.shape,
    deviceId: Uuid,
    label: z.string(),
    isDetected: z.boolean(),
  })
  .superRefine(checkClipLandmarkSize);
export type IncidentClip = z.infer<typeof IncidentClip>;

/**
 * 직전 10초 좌표는 사건 보고서가 승인된 뒤 `retention.clip_after_report_day`일(보고서가 없으면 종료 뒤 같은 날 수)이 지나면 지웁니다.
 * 지난 뒤에는 `isExpired`가 참이고 `clips`가 비어 있으며 앱은 재생 자리에 "보존 기간이 지났습니다"를 보여 줍니다.
 * `expiresAt`은 좌표를 지우는 시각입니다. 아직 끝나지 않은 사건이나 보고서가 승인 전이면 정해지지 않아 `null`입니다.
 */
export const IncidentClipsResponse = z.looseObject({
  isExpired: z.boolean(),
  expiresAt: DateTime.nullable(),
  clips: z.array(IncidentClip),
});
export type IncidentClipsResponse = z.infer<typeof IncidentClipsResponse>;

// ── 조치 뒤 열람 연장 `POST /incidents/{incidentId}/contact-view-extensions` (F-INC-02) ──

/**
 * 연장 요청은 본문이 없습니다. 조치한 본인만 `incident.contact_view_extend_min`분씩 `incident.contact_view_extend_max_count`번까지 늘릴 수 있고,
 * 끝나기 10분 전부터만 받습니다. 끝난 뒤나 횟수를 넘었거나 너무 일찍 요청하거나 조치하지 않은 사람이 요청하면 409 `CONTACT_VIEW_EXTEND_NOT_ALLOWED`입니다.
 * 응답은 늘어난 마지막 시각과 지금까지 연장한 횟수입니다.
 */
export const ContactViewExtensionResponse = z.looseObject({
  contactViewUntil: DateTime,
  extendCount: z.number().int().positive(),
});
export type ContactViewExtensionResponse = z.infer<typeof ContactViewExtensionResponse>;

// ── 실시간 열람 `POST /incidents/{incidentId}/live-tokens`·`live-extensions` (F-LIVE-01, 06장 3-5, 이슈 #182) ──

/** 실시간 스켈레톤 WebSocket 접속용 1회용 티켓. 발급 뒤 `live.ws_ticket_ttl_sec`초 안에 한 번만 쓸 수 있습니다. */
export const LiveSkeletonToken = z.looseObject({ wsTicket: z.string().min(1) });
export type LiveSkeletonToken = z.infer<typeof LiveSkeletonToken>;

/** LiveKit 시청 접속 정보. 영상에 동의하지 않은 대상자이거나 영상 기능이 꺼져 있으면 응답의 `video`가 `null`입니다. */
export const LiveVideoToken = z.looseObject({
  url: z.string().min(1),
  roomName: z.string().min(1),
  token: z.string().min(1),
});
export type LiveVideoToken = z.infer<typeof LiveVideoToken>;

/**
 * `POST /incidents/{incidentId}/live-tokens`는 본문이 없습니다. 로그인한 수신자별로 발급합니다.
 * `expiresAt`은 열람이 끝나는 시각이고, 토큰 유효시간은 그 시각 이하입니다. 영상 미동의는 오류가 아니라 200과 `video: null`입니다(G-76).
 * 열람 시간이 끝났거나 조치 뒤면 403 `LIVE_ACCESS_EXPIRED`입니다. 관리자 토큰은 403입니다.
 */
export const LiveTokenResponse = z.looseObject({
  expiresAt: DateTime,
  skeleton: LiveSkeletonToken,
  video: LiveVideoToken.nullable(),
});
export type LiveTokenResponse = z.infer<typeof LiveTokenResponse>;

/**
 * `POST /incidents/{incidentId}/live-extensions`는 본문이 없습니다. 1·2차 담당자만, 사건이 진행 중일 때, 사건당 `incident.live_extend_max_count`번까지 받습니다.
 * 응답은 누른 시점부터 `incident.live_link_ttl_min`분 뒤의 새 `expiresAt`과 지금까지 연장한 횟수입니다(G-75). 넘으면 409 `LIVE_EXTEND_NOT_ALLOWED`입니다.
 * `extendCount`는 명세 06장에 없어 `[제안]`입니다.
 */
export const LiveExtensionResponse = z.looseObject({
  expiresAt: DateTime,
  extendCount: z.number().int().positive(),
});
export type LiveExtensionResponse = z.infer<typeof LiveExtensionResponse>;

// ── "상태 확인됨" `POST /incidents/{incidentId}/state-confirmations` (F-ESC-10 4번, 이슈 #129) ──

/**
 * 요청은 본문이 없습니다. 1·2차 담당자가 "상태를 볼 수 없음"(다음 동작 `UNOBSERVED`)인 사건에서 누르면 사건을 `RECOVERY_PENDING`으로 바꿔 체인을 멈춥니다(회복 통보 없음, G-58).
 * 이미 풀렸거나(좌표가 다시 들어옴·다른 담당자가 먼저 누름) "상태를 볼 수 없음"이 아닌 진행 중 사건이면 바꾸지 않고 `isConfirmed: false`와 지금 상태를 돌려줍니다.
 * 끝난 사건은 409 `INCIDENT_ALREADY_CLOSED`, 이 대상자의 1·2차가 아니면 403 `INCIDENT_ACTION_NOT_ALLOWED`입니다.
 * 응답은 조치 응답(`ActionResponse`)처럼 사건 ID와 처리한 뒤의 사건 상태를 줍니다(12/11 팀 확인. 명세 06장에 없어 `[제안]`).
 * 바꿨으면 감사 로그 `INCIDENT_STATE_CONFIRMED`를 남깁니다.
 */
export const StateConfirmationResponse = z.looseObject({
  incidentId: Uuid,
  /** 이 요청으로 "상태를 볼 수 없음"을 풀었는지 */
  isConfirmed: z.boolean(),
  /** 요청을 처리한 뒤 사건 상태 */
  status: IncidentStatus,
});
export type StateConfirmationResponse = z.infer<typeof StateConfirmationResponse>;

// ── 오탐으로 끝낸 사건 다시 열기 `POST /incidents/{incidentId}/reopenings` (F-INC-09, 이슈 #179) ──

/**
 * 요청은 본문이 없습니다. 1·2차 담당자가 오탐으로 끝난 지 `incident.reopen_window_min` 안에 부르면, 끝난 사건은 `DISMISSED` 그대로 두고
 * 같은 감지 정보로 새 사건을 만들어 체인을 1차부터 다시 시작합니다(F-INC-09 2번). 만들기라 201입니다.
 * 시간이 지났거나, 오탐으로 끝난 사건이 아니거나, 이미 다시 열었거나, 그 대상자에게 진행 중인 사건이 있으면 409 `INCIDENT_REOPEN_NOT_ALLOWED`이고,
 * 이 대상자의 1·2차가 아니면 403 `INCIDENT_ACTION_NOT_ALLOWED`입니다.
 * 응답은 새 사건 ID(`incidentId`)와 원래 사건 ID(`reopenedFromId`)입니다(06장 "새 사건 ID". 모양은 `[제안]`).
 */
export const IncidentReopeningResponse = z.looseObject({
  incidentId: Uuid,
  reopenedFromId: Uuid,
});
export type IncidentReopeningResponse = z.infer<typeof IncidentReopeningResponse>;

// ── 조치 기록 `POST /incidents/{incidentId}/actions` (F-INC-03, 06장 3-2) ──

/** 메모에 쓸 수 있는 글자 수(명세 03 F-INC-03 1번 "메모(200자)"). `config/detection.yaml`에 이 값의 키가 없어 여기에 둡니다. */
export const ACTION_MEMO_MAX_LENGTH = 200;

/** `clientRequestId`의 최대 길이. UUID(36자)가 들어가고 그보다 긴 값은 받지 않습니다. */
export const CLIENT_REQUEST_ID_MAX_LENGTH = 64;

/** 담당자가 저장할 수 있는 조치 종류(명세 03 F-INC-03 표). `ESCALATE_CHAIN`은 누움 확인(F-INC-08)이라 이 API로 받지 않습니다. */
export const RecordableActionType = ActionType.extract(["ON_SITE", "FALSE_ALARM", "CALL_119"]);
export type RecordableActionType = z.infer<typeof RecordableActionType>;

/**
 * 조치 요청(`ActionRequest`)이 받는 조치 종류. `RecordableActionType`에 `ESCALATE_CHAIN`을 더한 것입니다(F-INC-08 "낙상 체인으로 전환").
 * `ESCALATE_CHAIN`은 사건을 끝내지 않고 누움 확인 방식 사건을 `CHAIN`으로 바꾸는 요청이라, 끝난 사건의 조치만 보여 주는 보호자용 상세 응답의 `RecordableActionType`에는 넣지 않습니다.
 */
export const RequestableActionType = ActionType.extract(["ON_SITE", "FALSE_ALARM", "CALL_119", "ESCALATE_CHAIN"]);
export type RequestableActionType = z.infer<typeof RequestableActionType>;

/** 종료 수단 가운데 담당자가 고르는 셋(명세 05장 `ST-021`). 119 신고의 수단 `CALL_119`는 서버가 정합니다. */
export const ChosenCloseMethod = CloseMethod.extract(["SCREEN_ONLY", "PHONE", "VISIT"]);
export type ChosenCloseMethod = z.infer<typeof ChosenCloseMethod>;

/**
 * 조치 요청 본문. 사건 ID는 경로에 있습니다.
 * - `clientRequestId`: 버튼을 눌러 확인 창을 열 때 한 번 만들고, 다시 보낼 때도 같은 값입니다. 같은 값이 다시 오면 서버는 처음 결과를 돌려주고 조치를 더 만들지 않습니다.
 * - `closeMethod`: 오탐(`FALSE_ALARM`)과 현장 대응(`ON_SITE`)은 반드시 넣습니다(없으면 400 `VALIDATION_FAILED`). 119 신고(`CALL_119`)와 낙상 체인 전환(`ESCALATE_CHAIN`)은 넣지 않습니다(사건을 끝내지 않거나 서버가 정함).
 * - `memo`: 선택, 최대 `ACTION_MEMO_MAX_LENGTH`자. 로그와 감사 로그에는 남기지 않습니다.
 *
 * 사건 상태에 따라 받는 조합(`RECOVERY_PENDING`의 "확인하고 끝내기"는 `VISIT`이면 `ON_SITE`, `PHONE`·`SCREEN_ONLY`이면 `FALSE_ALARM` 등)은 상태를 알아야 판단할 수 있어 서버가 정합니다.
 */
export const ActionRequest = z
  .object({
    clientRequestId: z.string().min(1).max(CLIENT_REQUEST_ID_MAX_LENGTH),
    actionType: RequestableActionType,
    closeMethod: ChosenCloseMethod.optional(),
    memo: z.string().max(ACTION_MEMO_MAX_LENGTH).optional(),
  })
  .superRefine((request, ctx) => {
    if (request.actionType === "CALL_119" || request.actionType === "ESCALATE_CHAIN") {
      if (request.closeMethod !== undefined) {
        ctx.addIssue({ code: "custom", path: ["closeMethod"], message: "119 신고와 낙상 체인 전환은 종료 수단을 보내지 않습니다." });
      }
    } else if (request.closeMethod === undefined) {
      ctx.addIssue({ code: "custom", path: ["closeMethod"], message: "오탐과 현장 대응은 종료 수단이 필요합니다." });
    }
  });
export type ActionRequest = z.infer<typeof ActionRequest>;

/** 조치 응답 `200`의 `data`의 조치 부분. `actedBy`는 조치한 담당자의 ID이고 이름은 싣지 않습니다. */
export const ActionResponseAction = z.looseObject({
  id: Uuid,
  actionType: ActionType,
  actedBy: Uuid,
  actedAt: DateTime,
});
export type ActionResponseAction = z.infer<typeof ActionResponseAction>;

/**
 * 조치 응답 `200`의 `data`. `status`는 조치를 저장한 뒤의 사건 상태입니다(`RESOLVED`·`DISMISSED`).
 * 같은 `clientRequestId`로 다시 보내면 `action`은 처음 저장한 조치 그대로이고, `status`는 지금의 사건 상태입니다(그 사이 다른 담당자가 119 신고로 바꿨을 수 있음).
 */
export const ActionResponse = z.looseObject({
  incidentId: Uuid,
  status: IncidentStatus,
  action: ActionResponseAction,
});
export type ActionResponse = z.infer<typeof ActionResponse>;

/** 409 `INCIDENT_ALREADY_CLOSED`의 `details`. 사건의 지금 상태를 줍니다(앱이 화면을 그 상태로 바꿉니다). */
export const IncidentAlreadyClosedDetails = z.object({ status: IncidentStatus });
export type IncidentAlreadyClosedDetails = z.infer<typeof IncidentAlreadyClosedDetails>;

// ── 닫은 뒤 확인의 답 `POST /incidents/{incidentId}/close-check-replies` (명세 03 F-INC-10 4번, 06장 3-2, 부록 B 84번, 이슈 #135) ──
// 요청·응답의 필드 이름(`reply`·`repliedAt`)은 이 파일에서 정한 `[제안]`입니다. 값(`CALL_119`·`CONFIRM_FALSE`)은 부록 B 84번입니다.

/** 닫은 뒤 확인의 답: "119 신고"(F-INC-03의 닫힌 사건 119) 또는 "오탐 맞음". */
export const CloseCheckReply = z.enum(["CALL_119", "CONFIRM_FALSE"]);
export type CloseCheckReply = z.infer<typeof CloseCheckReply>;

/**
 * 닫은 뒤 확인의 답 요청 본문. 닫은 뒤 확인 알림(`INCIDENT_CLOSE_CHECK`)을 받은 담당자만 보냅니다.
 * - `clientRequestId`: 조치 요청과 같은 규칙입니다. "119 신고"는 조치 기록(`CALL_119`)으로 저장되므로 같은 값을 다시 보내면 처음 결과를 돌려줍니다.
 * - 오탐으로 닫은 지 `incident.reopen_window_min` 안에만 받습니다. 지나면 409 `INCIDENT_CHECK_NOT_PENDING`입니다.
 */
export const CloseCheckReplyRequest = z.object({
  clientRequestId: z.string().min(1).max(CLIENT_REQUEST_ID_MAX_LENGTH),
  reply: CloseCheckReply,
});
export type CloseCheckReplyRequest = z.infer<typeof CloseCheckReplyRequest>;

/** 닫은 뒤 확인의 답 응답 `200`의 `data`. `status`는 답을 저장한 뒤의 사건 상태입니다("119 신고"면 `RESOLVED`, "오탐 맞음"이면 `DISMISSED`). */
export const CloseCheckReplyResponse = z.looseObject({
  incidentId: Uuid,
  status: IncidentStatus,
  reply: CloseCheckReply,
  repliedAt: DateTime,
});
export type CloseCheckReplyResponse = z.infer<typeof CloseCheckReplyResponse>;

// ── 출동 뒤 도착 확인의 답 `POST /incidents/{incidentId}/dispatch-checks` (명세 03 F-INC-11 2번, 06장 3-2, 부록 B 84번, 이슈 #135) ──
// 요청·응답의 필드 이름(`reply`·`nextCheckAt`)은 이 파일에서 정한 `[제안]`입니다. 값(`ARRIVED`·`ON_THE_WAY`·`CANNOT_GO`)은 부록 B 84번입니다.

/** 도착 확인의 답: 도착함, 가는 중, 못 감. */
export const DispatchCheckReply = z.enum(["ARRIVED", "ON_THE_WAY", "CANNOT_GO"]);
export type DispatchCheckReply = z.infer<typeof DispatchCheckReply>;

/**
 * 도착 확인의 답 요청 본문. "현장 출동"으로 사건을 끝낸 본인만, "도착하셨나요?"(`DISPATCH_CHECK`)를 받고 답을 기다리는 동안 보냅니다.
 * 기다리는 질문이 없으면(이미 답함, 답 시간이 지나 119 보류로 넘어감) 409 `INCIDENT_CHECK_NOT_PENDING`입니다.
 */
export const DispatchCheckRequest = z.object({
  reply: DispatchCheckReply,
});
export type DispatchCheckRequest = z.infer<typeof DispatchCheckRequest>;

/** 도착 확인의 답 응답 `200`의 `data`. `nextCheckAt`은 "가는 중"이라 다시 물을 시각이고, 그 밖에는 `null`입니다. */
export const DispatchCheckResponse = z.looseObject({
  incidentId: Uuid,
  reply: DispatchCheckReply,
  nextCheckAt: DateTime.nullable(),
});
export type DispatchCheckResponse = z.infer<typeof DispatchCheckResponse>;

// ── 결과 분류 `PUT /incidents/{incidentId}/outcome` (F-INC-04, 06장 2, 이슈 #676) ──

/**
 * 결과 분류 요청 본문. 사건 ID는 경로에 있습니다. 권한은 그 대상자의 1·2차 담당자와 생활지원사(SW)입니다(06장 2).
 * - `falseAlarmReason`은 `outcome`이 `FALSE_ALARM`일 때만 값을 넣고, 그 밖에는 `null`입니다(아니면 400 `VALIDATION_FAILED`).
 * - 오탐인데 사유가 `null`인 요청도 받습니다. 조치가 `FALSE_ALARM`이면 결과가 오탐으로 자동 기록되고 사유만 나중에 고치기 때문입니다(03장 F-INC-04 5번). `[제안]`
 * - 같은 값으로 다시 보내도 결과는 같습니다(PUT). 저장하면 감사 로그 `INCIDENT_RESULT_CLASSIFIED`를 남깁니다(02장).
 */
export const IncidentOutcomeRequest = z
  .object({
    outcome: IncidentOutcome,
    falseAlarmReason: FalseAlarmReason.nullable(),
  })
  .superRefine((request, ctx) => {
    if (request.outcome !== "FALSE_ALARM" && request.falseAlarmReason !== null) {
      ctx.addIssue({ code: "custom", path: ["falseAlarmReason"], message: "오탐 사유는 결과가 오탐일 때만 보냅니다." });
    }
  });
export type IncidentOutcomeRequest = z.infer<typeof IncidentOutcomeRequest>;

/** 결과 분류 응답 `200`의 `data`. 저장한 뒤의 사건 상세(`IncidentDetail`) 전체라 화면이 상세를 다시 부르지 않습니다. `[제안]` */
export const IncidentOutcomeResponse = IncidentDetail;
export type IncidentOutcomeResponse = IncidentDetail;

// ── 타임라인 메모 `POST /incidents/{incidentId}/timeline-notes` (F-INC-06, 06장 2, 이슈 #178) ──

/** 메모 글의 최대 글자 수. 명세가 정하지 않아 반려 사유(`SW-032`, 500자)에 맞췄습니다. `[제안]` */
export const TIMELINE_NOTE_TEXT_MAX = 500;

/**
 * 메모 추가 요청. 배정된 담당자(생활지원사·사회복지사)가 "14:35 전화, 미수신"처럼 직접 한 일을 남깁니다(출처 `[입력]`).
 * - `text`: 앞뒤 공백을 빼고 1~500자.
 * - `notedAt`: 메모가 가리키는 시각(`incident_notes.noted_at`, 07장 4-4). 보내지 않으면 서버가 받은 시각입니다.
 *   사건 감지 시각보다 앞이거나 서버 시각보다 뒤면 400 `VALIDATION_FAILED`입니다. `[제안]`
 * 요청·응답의 모양은 명세 06장이 정하지 않아 `[제안]`입니다. 자동 기록을 고치거나 지우는 API는 두지 않습니다.
 */
export const TimelineNoteCreateRequest = z.strictObject({
  text: z.string().trim().min(1).max(TIMELINE_NOTE_TEXT_MAX),
  notedAt: DateTime.optional(),
});
export type TimelineNoteCreateRequest = z.infer<typeof TimelineNoteCreateRequest>;

/** 메모 추가 응답 `201`의 `data`. 타임라인 한 줄(06장 8-6)과 같은 모양이고 `kind`는 `NOTE`, `source`는 `INPUT`, `detail`은 `{ text }`입니다. `[제안]` */
export const TimelineNoteCreateResponse = TimelineEntry.extend({
  kind: z.literal("NOTE"),
  source: z.literal("INPUT"),
  detail: z.looseObject({ text: z.string() }),
});
export type TimelineNoteCreateResponse = z.infer<typeof TimelineNoteCreateResponse>;

/**
 * 결과를 분류할 수 있는 사건 상태: 끝난 사건(`RESOLVED`·`DISMISSED`)입니다(03장 F-INC-04 1번 "사건이 끝난 뒤").
 * 대응 중(`ST-020`의 대응 중 상태)도 상태는 `RESOLVED`라 받습니다. 그 밖의 상태는 409 `INCIDENT_NOT_CLOSED`입니다. `[제안]`
 */
export const OutcomeClassifiableStatus = IncidentStatus.extract(["RESOLVED", "DISMISSED"]);
export type OutcomeClassifiableStatus = z.infer<typeof OutcomeClassifiableStatus>;

/**
 * 409 `INCIDENT_NOT_CLOSED`의 `details`. 사건의 지금 상태를 줍니다(`IncidentAlreadyClosedDetails`와 같은 모양).
 * 모양은 같아도 오류 코드마다 `details` 형식을 따로 두어, 한쪽 409에 칸을 더할 때 다른 쪽이 함께 바뀌지 않게 이름을 나눴습니다.
 */
export const IncidentNotClosedDetails = z.object({ status: IncidentStatus });
export type IncidentNotClosedDetails = z.infer<typeof IncidentNotClosedDetails>;

// ── 관리자: 모의 119 접수 내역 `GET /emergency-calls` (F-ESC-07, F-ADM-02, `AD-061`, 이슈 #137) ──

/**
 * 접수 내역 쿼리. 관리자(AD)만 부릅니다. 접수 기록이 생긴 시각의 최신순이고 커서 방식입니다.
 * `incidentId`를 보내면 그 사건의 접수 기록만 나옵니다(Discord 메시지의 `AD-061` 링크 `?incidentId=`, 06장 8-7).
 */
export const EmergencyCallListQuery = CursorQuery.extend({
  incidentId: Uuid.optional(),
});
export type EmergencyCallListQuery = z.output<typeof EmergencyCallListQuery>;

/** 접수 결과. `PENDING`은 아직 접수 응답을 받지 못함(보내는 중이거나 다시 시도 전), `ACCEPTED`는 접수 번호를 받음, `FAILED`는 접수 실패(F-ESC-07 4번). */
export const EmergencyCallResult = z.enum(["PENDING", "ACCEPTED", "FAILED"]);
export type EmergencyCallResult = z.infer<typeof EmergencyCallResult>;

/**
 * 접수 내역 `data[]`의 한 줄. 신고 내용(이름·주소·나이·성별)은 싣지 않습니다. 대상자 성명만 사건 목록과 같이 가리지 않고 싣습니다(F-ADM-02).
 * `recoveryNotifiedAt`이 있으면 화면은 "정상 회복 알림"과 그 시각을 보입니다(F-ESC-07 6번).
 */
export const EmergencyCallListItem = z.looseObject({
  id: Uuid,
  /** 접수 기록이 생긴 시각(`emergency_calls.created_at`). 표의 "접수 시각"입니다. */
  createdAt: DateTime,
  incident: z.looseObject({ id: Uuid, displayNo: z.string(), type: IncidentType, status: IncidentStatus, isTest: z.boolean(), detectedAt: DateTime }),
  recipient: z.looseObject({ id: Uuid, name: z.string() }),
  trigger: EmergencyCallTrigger,
  result: EmergencyCallResult,
  /** 접수 실패 사유 코드(`TIMEOUT`·`HTTP_404` 등). 실패가 아니면 `null`. 개인정보·주소를 넣지 않습니다. */
  failReason: z.string().nullable(),
  /** 모의 119(Discord 웹훅)를 마지막으로 부른 시각. 부르기 전이면 `null` */
  sentAt: DateTime.nullable(),
  acceptedAt: DateTime.nullable(),
  /** 접수 번호(Discord 메시지 ID). 접수 전이면 `null` */
  acceptNo: z.string().nullable(),
  retryCount: z.number().int().nonnegative(),
  recoveryNotifiedAt: DateTime.nullable(),
});
export type EmergencyCallListItem = z.infer<typeof EmergencyCallListItem>;

/**
 * 신고 내용(F-ESC-03): 이름, 주소, 나이·성별, 감지 시각, 상황. `emergency_calls.payload_enc`를 푼 값이고 건강정보·전화번호는 없습니다.
 * 저장된 신고 내용을 풀지 못했으면 `report`가 `null`이고 `isReportUnavailable`이 참입니다.
 */
export const EmergencyCallReport = z.looseObject({
  name: z.string(),
  address: z.looseObject({ region: z.string(), detail: z.string().nullable() }),
  age: z.number().int().nonnegative(),
  gender: z.string(),
  detectedAt: DateTime,
  situation: z.string(),
});
export type EmergencyCallReport = z.infer<typeof EmergencyCallReport>;

/**
 * `GET /emergency-calls/{emergencyCallId}`의 `data`. 관리자(AD)만 부르고, 부를 때마다 상세 주소 조회로 감사 로그를 남깁니다(01장 3, S13).
 * 상세 주소는 관리자 화면 가운데 `AD-061`과 대상자 등록·수정에서만 보입니다.
 */
export const EmergencyCallDetail = EmergencyCallListItem.extend({
  report: EmergencyCallReport.nullable(),
  isReportUnavailable: z.boolean(),
});
export type EmergencyCallDetail = z.infer<typeof EmergencyCallDetail>;

// ── 도움 요청 `POST /help-requests`, 취소 `POST /help-requests/{incidentId}/cancellation` (명세 03 F-DET-05, 06장 3-2, 이슈 #170) ──
// 대상자 폰(F-AUTH-11, #169)만 부릅니다. 요청·응답의 필드 이름은 이 파일에서 정한 `[제안]`입니다.

/**
 * 도움 요청 요청 본문.
 * - `clientRequestId`: 폰이 요청마다 새로 만드는 UUID입니다. 서버에 닿지 않아 다시 보낼 때(F-DET-05 6번) 같은 값을 보내면 처음 결과를 돌려줍니다.
 */
export const HelpRequestRequest = z.object({
  clientRequestId: Uuid,
});
export type HelpRequestRequest = z.infer<typeof HelpRequestRequest>;

/**
 * 도움 요청 응답의 `data`. 새 사건이면 `201`, 진행 중인 사건에 기록했으면 `200`입니다.
 * - `isMerged`: 진행 중인 사건에 "도움 요청"을 기록하고 그 사건을 바로 119로 넘겼으면 true. 취소할 수 없습니다.
 * - `cancelDeadlineAt`: 이 시각 전까지만 취소할 수 있습니다(DB 시각). 합친 요청은 null입니다.
 * - "119 신고됨"은 이 응답이 아니라 접수 결과로 알립니다(F-ESC-07, 접수 전에는 "신고됨"을 보이지 않음).
 */
export const HelpRequestResponse = z.looseObject({
  incidentId: Uuid,
  status: IncidentStatus,
  isMerged: z.boolean(),
  cancelDeadlineAt: DateTime.nullable(),
});
export type HelpRequestResponse = z.infer<typeof HelpRequestResponse>;

/** 도움 요청 취소 응답 `200`의 `data`. 취소하면 사건은 `DISMISSED`, 종료 수단 `SELF_CONFIRM`입니다(01장 4-1). */
export const HelpRequestCancellationResponse = z.looseObject({
  incidentId: Uuid,
  status: IncidentStatus,
  closeMethod: CloseMethod,
});
export type HelpRequestCancellationResponse = z.infer<typeof HelpRequestCancellationResponse>;

// ── 본인 확인의 답 `POST /incidents/{incidentId}/self-check` (명세 03 F-INC-12 2번, 06장 3-2, 이슈 #170) ──

/** 본인 확인의 답: "괜찮아요(아니오)" 또는 "도와주세요(예)". */
export const SelfCheckReply = z.enum(["OK", "HELP"]);
export type SelfCheckReply = z.infer<typeof SelfCheckReply>;

/** 본인 확인의 답 요청 본문. 대상자 폰만 보냅니다. 사건이 끝났거나 본인 확인 대상이 아니면 409 `INCIDENT_CHECK_NOT_PENDING`입니다. */
export const SelfCheckRequest = z.object({
  reply: SelfCheckReply,
});
export type SelfCheckRequest = z.infer<typeof SelfCheckRequest>;

/** 본인 확인의 답 응답 `200`의 `data`. `status`는 답을 저장한 뒤의 사건 상태입니다(`OK`면 `DISMISSED`, `HELP`면 `ESCALATED_119`). */
export const SelfCheckResponse = z.looseObject({
  incidentId: Uuid,
  status: IncidentStatus,
  reply: SelfCheckReply,
  repliedAt: DateTime,
});
export type SelfCheckResponse = z.infer<typeof SelfCheckResponse>;

// ── 상세 `GET /incidents/{incidentId}` (보호자, `GD-020`, F-ESC-01, 이슈 #102) ──

/**
 * 보호자가 부른 사건 상세 `data`. 담당자용 `IncidentDetail`에서 값을 빼지 않고 따로 고른 허용 목록입니다(06장 3-4, 05장 `GD-020`).
 * 의심 점수, 감지 근거, 주소, 전화번호, 카메라, 직전 10초 좌표, 담당자 이름은 없습니다. 필드 이름은 `[제안]`입니다.
 * - `staff.isNotified`: 1·2차 담당자에게 알림이 나갔는지. `isAcknowledged`: 담당자가 알림을 열었거나 조치했는지.
 * - `staff.action`: 가장 나중 조치. 조치 전이면 `null`.
 * - `isNoResponse`: 담당자 조치 없이 무응답·발송 실패·관찰 불가로 119에 넘어갔는지.
 * - `emergencyCall.result`: 119(모의) 접수 결과. 신고가 없으면 `emergencyCall`이 `null`입니다. `ACCEPTED`일 때만 "신고했습니다"를 보입니다.
 * - `isFalseAlarm`: 확인 결과 이상이 없었던 사건(결과 분류가 있으면 그 값, 없으면 마지막 조치).
 */
export const GuardianIncidentDetail = z.looseObject({
  id: Uuid,
  type: IncidentType,
  status: IncidentStatus,
  isTest: z.boolean(),
  detectedAt: DateTime,
  recipient: z.looseObject({ id: Uuid, name: z.string() }),
  staff: z.looseObject({
    isNotified: z.boolean(),
    isAcknowledged: z.boolean(),
    action: z.looseObject({ actionType: RecordableActionType, actedAt: DateTime }).nullable(),
  }),
  isNoResponse: z.boolean(),
  emergencyCall: z.looseObject({ result: EmergencyCallResult }).nullable(),
  isClosed: z.boolean(),
  isFalseAlarm: z.boolean(),
});
export type GuardianIncidentDetail = z.infer<typeof GuardianIncidentDetail>;
