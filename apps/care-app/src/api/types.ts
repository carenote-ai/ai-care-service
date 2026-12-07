// 로그인·내 정보 API의 요청·응답 모양.
// `packages/contracts`에 아직 이 형식이 없어(#82가 서버와 함께 contract PR로 올림) 명세 02 F-AUTH-04·05, 06 2-1에
// 적힌 필드만 여기에 둡니다. contracts에 올라오면 이 파일의 타입을 contracts의 것으로 바꿉니다(PR 본문 "중간발표 뒤 남은 조건").
import type {
  ActionType,
  CloseMethod,
  EscalationMode,
  EscalationPhase,
  IncidentOutcome,
  IncidentStatus,
  IncidentType,
  PostureSummary,
  RecheckResult,
  ReportStatus,
  Role,
  Step,
  UserStatus,
} from "@ai-care/contracts";

export type TokenDelivery = "BODY" | "COOKIE";

/** `POST /auth/sessions` 요청. care-app은 `clientType`을 `CARE_APP`으로 보냅니다(부록 B 172번). */
export interface LoginRequest {
  loginId: string;
  password: string;
  clientType: "CARE_APP";
  tokenDelivery: TokenDelivery;
}

/** `POST /auth/sessions` 응답의 `data`. 갱신 토큰은 `BODY`일 때만 오고 `COOKIE`면 `null`입니다. */
export interface LoginResponse {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string | null;
  refreshTokenExpiresAt: string;
  accountStatus: UserStatus;
  mustChangePassword: boolean;
}

/** `POST /auth/tokens` 응답의 `data`. 갱신 토큰 값은 바뀌지 않고 유효기간만 다시 잡힙니다. */
export interface RefreshResponse {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshTokenExpiresAt: string;
}

/** `GET /users/me` 응답의 `data`. */
export interface Me {
  id: string;
  name: string;
  role: Role;
  status: UserStatus;
  /** 소속 기관(`agency`, 규약 3-1) 이름. 없으면 `null`. 필드 이름은 #82가 contracts에 올릴 때 확정합니다. */
  agencyName: string | null;
  /** 1·2차로 배정돼 있는지. 로그아웃 확인 창을 거칠지 정합니다(F-AUTH-04 5번). */
  hasAlertAssignment: boolean;
}

/**
 * `GET /incidents/{incidentId}` 응답의 `data` 가운데 긴급 창(`ST-010`)이 쓰는 필드만(명세 06장 3-4).
 * `packages/contracts`에 사건 상세 형식이 아직 없어 로컬 타입으로 둡니다(#130이 서버와 함께 contract PR로 올림).
 * 보호자가 부르면 `cameras`·`chain`이 빠지고 `recipient`는 이름만 옵니다(응답에서 빠지므로 optional).
 */
export interface IncidentSummary {
  id: string;
  type: IncidentType;
  status: IncidentStatus;
  isTest: boolean;
  detectedAt: string;
  recipient: { id: string; name: string };
  cameras?: Array<{ deviceId: string; label: string; location: string; isTracking?: boolean }>;
  chain?: { step: Step | null; timer: EscalationPhase | null; dueAt: string | null };
}

/** 사건 상세가 어느 화면을 여는지: `RESPONSE`는 `ST-020`, `RECORD`는 `ST-031`(명세 06장 3-4). 판단은 서버가 합니다. */
export type IncidentView = "RESPONSE" | "RECORD";

/**
 * `GET /incidents/{incidentId}` 응답의 `data`(담당자용, 명세 06장 3-4)로, `ST-020`·`ST-031`이 쓰는 모양입니다.
 * `packages/contracts`에 사건 상세 형식이 아직 없어 로컬 타입으로 둡니다(#130이 서버와 함께 contract PR로 올리면 그쪽으로 옮김).
 * 필드 이름과 모양은 명세 그대로이고, 명세가 모양을 정하지 않은 것은 아래 주석에 적었습니다.
 * `addressDetail`·`phone`은 주소를 열 수 있을 때만 응답에 있습니다(화면이 가리는 것이 아니라 응답에 없는 값입니다).
 */
export interface IncidentDetail {
  id: string;
  displayNo: string;
  type: IncidentType;
  status: IncidentStatus;
  escalationMode: EscalationMode;
  isTest: boolean;
  detectedAt: string;
  recipient: {
    id: string;
    name: string;
    age: number;
    gender: "F" | "M";
    addressRegion: string;
    addressDetail?: string | null;
    /** 주소를 풀지 못했으면 참(`addressDetail`은 `null`) */
    addressError?: boolean;
    phone?: string | null;
  };
  cameras: Array<{ deviceId: string; label: string; location: string; isTracking?: boolean }>;
  detection: { score: number | null; verification: string; features: Record<string, number | boolean> };
  chain: {
    step: Step | null;
    timer: EscalationPhase | null;
    dueAt: string | null;
    recheckResult: RecheckResult | null;
    observation: { isRealtimeOk: boolean; postureSummary: PostureSummary | null };
  };
  guardian: { isAlertEnabled: boolean; readAt: string | null };
  live: { expiresAt: string | null; isVideoAvailable: boolean } | null;
  /**
   * 조치. 명세 3-4의 예시에는 `null`만 있고 3-2 응답에는 `actedBy`(사용자 ID)만 있어, 화면의 "○○님이"에 쓸 이름 `actedByName`은
   * 이 앱의 가정입니다(PR 본문 "명세와 다른 곳").
   */
  action: { id: string; actionType: ActionType; actedBy: string; actedByName?: string | null; actedAt: string } | null;
  /** 결과 분류. 모양을 명세가 정하지 않아 화면은 읽지 않습니다. */
  outcome: unknown;
  /** 종료 수단과 이어진 새 사건 번호. 끝낸 사람의 필드 이름은 명세가 정하지 않아 읽지 않습니다. */
  close: { closeMethod: CloseMethod; linkedIncidentId: string | null } | null;
  emergencyCall: { isAccepted: boolean; acceptedAt: string | null } | null;
  lateBySec: number | null;
  resumedAt: string | null;
  /** 1·2차 담당자 이름(v0.15 `[제안]`, 부록 B 198번) */
  assignees?: Array<{ order: 1 | 2; name: string }>;
  /** 사건 보고서(v0.15 `[제안]`, 부록 B 231번). 없으면 `null` */
  report?: { id: string; status: ReportStatus } | null;
  myPermissions: {
    canAct: boolean;
    canExtendLive: boolean;
    view: IncidentView;
    /** 대응 중일 때 주소가 보이는 마지막 시각. 아니면 `null` */
    contactViewUntil: string | null;
    canExtendContactView: boolean;
    /**
     * 오탐으로 끝난 사건에서 "119 신고"를 아직 누를 수 있는 마지막 시각(`incident.reopen_window_min`을 서버가 계산한 값).
     * 명세 06장 3-4에 없는 이 앱의 가정입니다(#132, PR 본문 "#108이 맞춰야 할 것"). 없거나 `null`이면 시각으로 막지 않고 서버의 409에 맡깁니다.
     */
    call119Until?: string | null;
  };
}

/**
 * `GET /incidents` 요청의 쿼리(명세 03 F-INC-05, 05장 `ST-030`: 상태·종류·기간·대상자, 커서 20건씩).
 * 명세 06장은 쿼리 이름을 정하지 않아 이 이름은 이 앱의 가정입니다(PR 본문 "#130이 맞춰야 할 것").
 * 커서 방식만 씁니다(오프셋 없음). `isTest`는 보내지 않아 서버 기본(테스트 건도 넣음, 명세 06장 1)을 따릅니다.
 */
export interface IncidentListQuery {
  /** 거를 상태. 여러 개를 `status=A&status=B`로 보냅니다. 없으면 모든 상태 */
  status?: readonly IncidentStatus[];
  type?: IncidentType;
  /** 감지 시각의 기간(`from` 이상 `to` 미만, 오프셋을 붙인 ISO 8601) */
  from?: string;
  to?: string;
  recipientId?: string;
  /** 앞 쪽 응답의 `meta.nextCursor`. 값의 뜻은 서버만 압니다. */
  cursor?: string;
  /** 한 번에 받을 건수(기본 20, 최대 100) */
  limit?: number;
}

/**
 * `GET /incidents` 응답의 `data` 한 줄(`ST-030`). 명세 06장은 목록 한 줄의 모양을 정하지 않아, 사건 상세(3-4)의 필드 이름을
 * 그대로 가져온 이 앱의 가정입니다. 상세 주소와 전화번호는 목록 응답에 넣지 않습니다(이슈 #133 "하지 말 것").
 * 긴급 창(`ST-010`)과 같은 순서로 놓으려고 `IncidentSummary`(카메라·`chain`)를 넓힌 모양입니다.
 */
export interface IncidentListItem extends IncidentSummary {
  displayNo: string;
  cameras: Array<{ deviceId: string; label: string; location: string; isTracking?: boolean }>;
  chain: { step: Step | null; timer: EscalationPhase | null; dueAt: string | null };
  /** 조치. 조치 전이면 `null` */
  action: { actionType: ActionType; actedAt: string } | null;
  /** 결과 분류(`IncidentOutcome`). 분류 전이면 `null` */
  outcome: IncidentOutcome | null;
  /**
   * 호출한 사람 기준의 열람 범위. 사건 상세의 `myPermissions`에서 `view`·`contactViewUntil`만 가져온 가정입니다.
   * 현장 대응·119 신고로 끝난 사건이 1·2차 담당자에게(연장했으면 연장한 본인에게는 연장한 시간까지) "대응 중"인 동안
   * `view`는 `RESPONSE`이고 `contactViewUntil`은 그 마지막 시각입니다. 60분을 앱이 재지 않고 이 값을 따릅니다.
   */
  myPermissions: { view: IncidentView; contactViewUntil: string | null };
}

/** 커서 목록 한 쪽. `nextCursor`가 `null`이면 더 없습니다. */
export interface IncidentListPage {
  items: IncidentListItem[];
  nextCursor: string | null;
}

/** 메모에 쓸 수 있는 글자 수(명세 03 F-INC-03 1번 "메모(200자)"). `config/detection.yaml`에 이 값의 키가 없습니다. */
export const ACTION_MEMO_MAX_LENGTH = 200;

/** 조치를 저장할 때 고르는 조치 종류(명세 03 F-INC-03 표). `ESCALATE_CHAIN`은 누움 확인(F-INC-08)이라 이 창에 없습니다. */
export type RecordableActionType = Extract<ActionType, "ON_SITE" | "FALSE_ALARM" | "CALL_119">;

/** 종료 수단 가운데 담당자가 고르는 셋(명세 05장 ST-021) */
export type ChosenCloseMethod = Extract<CloseMethod, "SCREEN_ONLY" | "PHONE" | "VISIT">;

/**
 * `POST /incidents/{incidentId}/actions` 요청(명세 06장 3-2). `packages/contracts`에 아직 없어 로컬 타입으로 둡니다.
 * `closeMethod`는 오탐과 현장 대응에서 반드시 넣고, 119 신고는 넣지 않습니다(서버가 `CALL_119`로 정함).
 * `clientRequestId`는 버튼을 눌러 확인 창을 열 때 한 번 만들고 다시 보낼 때도 같은 값입니다.
 */
export interface ActionRequest {
  clientRequestId: string;
  actionType: RecordableActionType;
  closeMethod?: ChosenCloseMethod;
  memo?: string;
}

/** `POST /incidents/{incidentId}/actions` 응답의 `data`(명세 06장 3-2) */
export interface ActionResponse {
  incidentId: string;
  status: IncidentStatus;
  action: { id: string; actionType: ActionType; actedBy: string; actedAt: string };
}

/** `POST /notifications/{notificationId}/events` 요청(명세 06장 3-3). 로그인한 앱은 `ackToken`을 싣지 않습니다. */
export interface NotificationEventRequest {
  status: "DELIVERED" | "READ";
  occurredAt: string;
}

/** `POST /notifications/{notificationId}/events` 응답의 `data` */
export interface NotificationEventResponse {
  notificationId: string;
  status: "DELIVERED" | "READ";
  incident: { id: string; isActive: boolean };
}
