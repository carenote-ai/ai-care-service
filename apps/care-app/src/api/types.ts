// 로그인·내 정보 API의 요청·응답 모양.
// `packages/contracts`에 아직 이 형식이 없어(#82가 서버와 함께 contract PR로 올림) 명세 02 F-AUTH-04·05, 06 2-1에
// 적힌 필드만 여기에 둡니다. contracts에 올라오면 이 파일의 타입을 contracts의 것으로 바꿉니다(PR 본문 "중간발표 뒤 남은 조건").
import type {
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

/**
 * `POST /auth/tokens` 응답의 `data` (부록 B 335번). 갱신할 때마다 갱신 토큰이 바뀝니다.
 * `refreshToken`은 본문 방식에서 새 값이 생겼을 때만 있고, 쿠키 방식과 유예 시간 안의 재시도는 `null`입니다.
 */
export interface RefreshResponse {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string | null;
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
  /**
   * 가입 반려 사유(`CM-030`). `REJECTED`일 때만 값이 있고 그 밖에는 `null`입니다(#86).
   * #86 전의 서버는 이 필드를 싣지 않으므로 없을 수도 있습니다.
   */
  rejectedReason?: string | null;
  /** 임시 비밀번호로 초기화된 상태(`CM-011`, #163). 앱을 다시 열어 이어 가는 세션에서도 `CM-011`을 지키려고 봅니다. 옛 서버는 싣지 않습니다. */
  mustChangePassword?: boolean;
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
  IncidentClipsResponse,
  IncidentClose,
  IncidentDetail,
  IncidentDetailRecipient,
  IncidentEmergencyCall,
  IncidentListItem,
  IncidentListPermissions,
  IncidentMyPermissions,
  IncidentReopeningResponse,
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
  /** 호출한 담당자 본인에게 간 체인 알림(#314). 담당자 응답에만 있고, 긴급 창은 이 값이 생긴 때 소리·창을 냅니다(#405). */
  myNotification?: IncidentDetail["myNotification"];
  /** 회복 확인 대기의 까닭(#1130). 옛 서버 응답에는 없습니다. */
  recovery?: IncidentDetail["recovery"];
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

/**
 * 조치 기록 `POST /incidents/{incidentId}/actions`(명세 06장 3-2)의 요청·응답과 상수는 `@ai-care/contracts`(PR #281, #108)가 정합니다.
 * 앱은 같은 이름으로 다시 내보내 화면이 한 곳에서 가져오게 합니다. 이 앱에만 있는 조치 타입은 없습니다.
 * (`clientRequestId`는 버튼을 눌러 확인 창을 열 때 한 번 만들어 다시 보낼 때도 같은 값, 메모 최대 길이는 `ACTION_MEMO_MAX_LENGTH`.)
 */
export { ACTION_MEMO_MAX_LENGTH } from "@ai-care/contracts";
export type { ActionRequest, ActionResponse, ChosenCloseMethod, RecordableActionType } from "@ai-care/contracts";

/** `POST /notifications/{notificationId}/events` 요청(명세 06장 3-3). 로그인한 앱은 `ackToken`을 싣지 않습니다. */
export interface NotificationEventRequest {
  status: "DELIVERED" | "READ";
  occurredAt: string;
}

/** `POST /notifications/{notificationId}/events` 응답의 `data`. 사건에 딸리지 않은 알림은 `incident`가 `null`입니다(contracts). */
export interface NotificationEventResponse {
  notificationId: string;
  status: "DELIVERED" | "READ";
  incident: { id: string; isActive: boolean } | null;
}

/** `GET /incidents/{incidentId}/emergency-band` 응답의 `data`(로그인 전 긴급 띠, contracts `EmergencyBandResponse`). 가린 이름과 사건 시각뿐입니다. */
export type { EmergencyBandResponse } from "@ai-care/contracts";
