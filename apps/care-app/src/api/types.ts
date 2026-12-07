// 로그인·내 정보 API의 요청·응답 모양.
// `packages/contracts`에 아직 이 형식이 없어(#82가 서버와 함께 contract PR로 올림) 명세 02 F-AUTH-04·05, 06 2-1에
// 적힌 필드만 여기에 둡니다. contracts에 올라오면 이 파일의 타입을 contracts의 것으로 바꿉니다(PR 본문 "중간발표 뒤 남은 조건").
import type {
  ActionType,
  CloseMethod,
  IncidentDetail,
  IncidentListItem,
  IncidentListQueryInput,
  IncidentStatus,
  Role,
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
 * 사건 조회 응답의 형식은 `@ai-care/contracts`(PR #265, #130)가 정합니다. 앱은 같은 이름으로 다시 내보내 화면이 한 곳에서 가져오게 합니다.
 * 보호자의 사건 상세·목록은 서버가 아직 열지 않아 403이므로(PR #267 "확인이 필요한 점" 11) 담당자용 모양만 씁니다.
 */
export type {
  ContactViewExtensionResponse,
  IncidentActionSummary,
  IncidentAssignee,
  IncidentCamera,
  IncidentClose,
  IncidentDetail,
  IncidentDetailRecipient,
  IncidentEmergencyCall,
  IncidentListItem,
  IncidentListPermissions,
  IncidentMyPermissions,
  IncidentView,
} from "@ai-care/contracts";

/**
 * 긴급 창(`ST-010`) 카드가 쓰는 사건 필드만(명세 06장 3-4). 같은 `GET /incidents/{incidentId}` 응답이라
 * contracts의 `IncidentDetail`에서 고른 일부입니다. 서버는 담당자에게 전체를 주므로 모자라는 것은 없습니다.
 */
export type IncidentSummary = Pick<IncidentDetail, "id" | "type" | "status" | "isTest" | "detectedAt"> & {
  recipient: Pick<IncidentDetail["recipient"], "id" | "name">;
  cameras?: IncidentDetail["cameras"];
  chain?: Pick<IncidentDetail["chain"], "step" | "timer" | "dueAt">;
};

/**
 * `GET /incidents` 요청의 쿼리. 이름과 뜻은 contracts의 `IncidentListQueryInput`을 따르고, 앱은 `status`를 항상 배열로,
 * `limit`을 숫자로 보냅니다. `isTest`는 보내지 않아 서버 기본(테스트 건도 넣음, 명세 06장 1)을 따릅니다.
 * 커서 방식만 씁니다(오프셋 없음).
 */
export type IncidentListQuery = Omit<IncidentListQueryInput, "status" | "limit" | "isTest"> & {
  /** 거를 상태. 여러 개를 `status=A&status=B`로 보냅니다. 없으면 모든 상태 */
  status?: readonly IncidentStatus[];
  /** 한 번에 받을 건수(기본 20, 최대 100) */
  limit?: number;
};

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
