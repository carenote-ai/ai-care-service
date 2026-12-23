// #82 로그인 서버가 붙기 전까지 `fetch`를 대신하는 mock 서버.
// `packages/contracts`의 응답 봉투 `{ data, meta }`·`{ error }`와 오류 코드를 그대로 따라 서버 응답처럼 돌려줍니다.
// 그래서 앱의 `src/api`는 mock일 때와 서버일 때 코드가 같고, 통합할 때 이 폴더와 `main.tsx`의 연결 한 줄만 빼면 됩니다.
import { createRecipientManageMock } from "./recipientManageMock.js";
import { MOCK_PREPARING_RECIPIENT_ID, createManagedRecipientsMock, mockPreparingAssignments, mockPreparingDetail, mockPreparingItems, mockRecipientActivity, mockRecipientDetail, mockRecipientDevices, mockRegistrationCode, mockRegistrationStatus } from "./recipients.js";
import { RecordableActionType,
  ActionRequest,
  ERRORS,
  IncidentOutcomeRequest,
  UserAbsenceRequest,
  type FalseAlarmReason,
  type IncidentOutcome,
  type ActionType,
  type CloseMethod,
  type EmergencyCallTrigger,
  type ErrorCode,
  type EscalationMode,
  type EscalationPhase,
  type FcmNotificationData,
  type GuardianRecipientListItem,
  type IncidentStatus,
  type IncidentType,
  type Role,
} from "@ai-care/contracts";
import type { DashboardBadge, DashboardItem, DashboardSummary, GuardianIncidentDetail, LiveClosedReason } from "@ai-care/contracts";
import type { ActionResponse, IncidentDetail, IncidentListItem, IncidentSummary, LoginRequest, Me } from "../api/index.js";
import { sortCards } from "../features/emergency/order.js";
import type { PushSource } from "../push/index.js";
import type { IncidentUpdate, LiveClosed, LiveFrame, RealtimeSource } from "../realtime/index.js";
import { mockClips } from "./incidentClips.js";
import { createMockDocuments, type MockDocuments } from "./documents.js";
import type { ChatAnswer } from "@ai-care/contracts";
import { createReportMock, type ReportMock } from "./reportsMock.js";
import { mockStatistics } from "./statisticsMock.js";
import { createSignupMock, type SignupDecision } from "./signupMock.js";
import { createMockVisitLogs, type MockVisitLogs } from "./visitLogs.js";
import { MOCK_ACCOUNTS, MOCK_TEMP_PASSWORD, MOCK_HOME_SUMMARY, MOCK_LOCK_RETRY_AFTER_SEC, mockDashboard, mockGuardianRecipients, mockInbox, type MockAccount } from "./fixtures.js";

export interface MockServerOptions {
  /** 접근 토큰이 살아 있는 시간(초). 실제 값은 서버의 `auth.access_token_ttl_min`입니다. */
  accessTokenTtlSec: number;
  /** 갱신 토큰이 살아 있는 시간(초). 실제 값은 `auth.refresh_token_ttl_day`입니다. */
  refreshTokenTtlSec: number;
  /** 쿠키 방식의 갱신 토큰 보관 자리. 브라우저가 쿠키를 들고 있는 것을 흉내 냅니다. */
  cookieJar?: CookieJar;
  /**
   * 서버가 가진 갱신 토큰 표를 어디에 둘지. 브라우저를 새로 고치면 mock 서버도 새로 만들어지므로,
   * 새로 고침 뒤에도 로그인이 이어지게 하려면 표를 저장소에 둡니다. 없으면 메모리에만 둡니다.
   */
  persistence?: Persistence;
  now?: () => Date;
}

export interface Persistence {
  read(): string | null;
  write(value: string): void;
}

export function createMemoryPersistence(): Persistence {
  let value: string | null = null;
  return { read: () => value, write: (v) => (value = v) };
}

/** mock 전용 키로 `localStorage`에 둡니다. */
export function createStoragePersistence(storage: Storage = window.localStorage): Persistence {
  const key = "cn.mock.refreshRecords";
  return {
    read: () => {
      try {
        return storage.getItem(key);
      } catch {
        return null;
      }
    },
    write: (v) => {
      try {
        storage.setItem(key, v);
      } catch {
        /* 저장하지 못하면 새로 고침 때 로그인이 풀립니다. */
      }
    },
  };
}

/** HttpOnly 쿠키 흉내. 앱 코드에서는 읽지 않고 mock 서버만 읽습니다. */
export interface CookieJar {
  get(): string | null;
  set(value: string | null): void;
}

export function createMemoryCookieJar(): CookieJar {
  let value: string | null = null;
  return { get: () => value, set: (v) => (value = v) };
}

/** 새로 고침해도 로그인 상태가 유지되도록 `localStorage`에 둔 쿠키 흉내(mock 전용 키). */
export function createStorageCookieJar(storage: Storage = window.localStorage): CookieJar {
  const key = "cn.mock.refreshCookie";
  return {
    get: () => {
      try {
        return storage.getItem(key);
      } catch {
        return null;
      }
    },
    set: (v) => {
      try {
        if (v === null) storage.removeItem(key);
        else storage.setItem(key, v);
      } catch {
        /* 저장하지 못하면 새로 고침 때 로그인이 풀립니다. */
      }
    },
  };
}

/**
 * mock 전용 토큰 유효시간(초). 서버의 `auth.access_token_ttl_min`·`auth.refresh_token_ttl_day` 값을 읽은 것이 아니라
 * 비슷한 길이로 흉내만 냅니다. 이 파일은 mock 분기 안에서만 불러와 배포 묶음에 들어가지 않습니다.
 */
export const MOCK_TOKEN_TTL = { accessTokenTtlSec: 900, refreshTokenTtlSec: 2_592_000 } as const;

/**
 * mock 전용 조치 규칙 값. 서버의 `incident.reopen_window_min`(오탐으로 끝낸 뒤 119 신고를 누를 수 있는 시간)과
 * `incident.contact_view_after_close_min`(대응 중 열람 시간)을 읽은 것이 아니라 비슷한 길이로 흉내만 냅니다(#132).
 */
export const MOCK_ACTION_RULES = { reopenWindowSec: 10 * 60, contactViewAfterCloseSec: 60 * 60, actionTimeoutSec: 60 } as const;

/**
 * mock 전용 실시간 열람 값. 서버의 `incident.live_link_ttl_min`(열람·연장 길이)과 `incident.live_extend_max_count`(사건당 연장 횟수)를
 * 읽은 것이 아니라 명세 03 F-LIVE-01의 값(10분, 3번)을 흉내만 냅니다(#183).
 */
export const MOCK_LIVE_RULES = { extendSec: 10 * 60, extendMaxCount: 3 } as const;

/** mock 서버가 가진 사건 하나. 사건 상세(`GET /incidents/{id}`)와 `INCIDENT_UPDATED`가 이 값에서 나옵니다. */
export interface MockIncident {
  id: string;
  recipientId: string;
  type: IncidentType;
  status: IncidentStatus;
  timer: EscalationPhase | null;
  /** 체인 단계. 재확인 전 늦은 기록이면 `null`(1·2차 모두에게 단계 없는 `INCIDENT_LATE_RECORD`만 감) */
  step: 1 | 2 | null;
  dueAt: string | null;
  detectedAt: string;
  recipientName: string;
  camera: string | null;
  /** 푸시로 알린 사건이면 그 알림 ID(열람 보고의 `notificationId`) */
  notificationId: string | null;
  /** 사건 상세가 `myNotification`으로 주는, 지금 로그인한 담당자의 체인 알림 ID. 푸시 없이도 알림이 있으면 값이 있습니다. */
  myNotificationId: string | null;
  isTest: boolean;
  /** 카메라가 여러 대일 때. 없으면 `camera` 한 대 */
  cameras: Array<{ label: string; isTracking: boolean }> | null;
  score: number | null;
  guardian: { isAlertEnabled: boolean; readAt: string | null };
  /** 담당자가 알림을 열람했는지(보호자 `GD-020` 대응 현황) */
  staffRead: boolean;
  /** `by`가 `SELF`이면 지금 로그인한 계정이 조치한 것입니다. */
  action: {
    actionType: ActionType;
    by: "SELF" | "OTHER";
    actedAt: string;
    /** 조치 API로 기록된 조치의 조치자 계정. 있으면 `by`보다 이 값으로 "내 조치"인지 정합니다(다른 계정으로 로그인하면 다른 담당자의 조치). */
    actedById?: string;
  } | null;
  close: { closeMethod: CloseMethod; linkedIncidentId: string | null } | null;
  /** `trigger`가 없으면 자동 신고(`NO_RESPONSE`)로 봅니다. */
  emergencyCall: { isAccepted: boolean; trigger?: EmergencyCallTrigger } | null;
  lateBySec: number | null;
  resumedAt: string | null;
  /** 회복 확인 대기의 까닭. `null`이면 상세에 키를 싣지 않습니다(옛 서버). */
  recovery: { by: "MOVEMENT" | "STAFF_CONFIRMED"; at: string } | null;
  /** 알림 방식. 누움 확인 사건은 `CONFIRM_ONLY`로 시작하고 "낙상 체인으로 전환"을 받으면 `CHAIN`이 됩니다(F-INC-08). */
  escalationMode: EscalationMode;
  /** 누움 확인 사건이 누운 지 몇 분째인지(상세 `lying.since`를 이 분만큼 전으로 만듭니다) */
  lyingMinutes: number;
  /** 거짓이면 1·2차가 아닌 배정 담당자입니다(조회만). */
  canAct: boolean;
  assignees: Array<{ order: 1 | 2; name: string }>;
  addressError: boolean;
  /** 참이면 직전 10초 좌표의 보존 기간이 지난 사건입니다. */
  isClipExpired: boolean;
  /** 대응 중(현장 대응·119 신고로 끝난 뒤) 주소를 볼 수 있는 마지막 시각(밀리초). 1·2차 담당자 가운데 조치한 본인에게는 연장한 시각까지 */
  contactViewUntilMs: number | null;
  /** 연장하지 않았을 때의 마지막 시각. 조치한 본인이 아닌 담당자는 여기서 닫힙니다. */
  contactViewBaseUntilMs: number | null;
  extendCount: number;
  /** 오탐으로 끝난 사건에서 "119 신고"·"오탐 취소"를 누를 수 있는 마지막 시각(밀리초). 오탐이 아니면 `null` */
  reopenUntilMs: number | null;
  /** 오탐 취소(F-INC-09, #179)로 만든 사건이면 원래 사건 ID. 원래 사건에서 새 사건으로 가는 연결은 `close.linkedIncidentId`입니다. */
  reopenedFromId: string | null;
  /** 결과 분류. 분류 전이면 `null` */
  outcome: IncidentOutcome | null;
  /** 이 사건의 사건 보고서(상세 `report`). 없으면 `null` */
  report: IncidentDetail["report"];
  /** 오탐 사유. 결과가 오탐이고 사유를 골랐을 때만 값 */
  falseAlarmReason: FalseAlarmReason | null;
  /** 거짓이면 지금 로그인한 담당자에게 배정되지 않은 대상자의 사건입니다(목록에 내지 않고 상세·조치는 404). */
  isAssigned: boolean;
  /** 실시간 열람이 끝나는 시각(밀리초). 열람 시간이 없는 사건이면 `null`. 사건이 진행 중이고 이 시각 전일 때만 열람할 수 있습니다. */
  liveExpiresAtMs: number | null;
  /** 실시간 열람을 연장한 횟수 */
  liveExtendCount: number;
  /** 참이면 지금 로그인한 담당자가 닫은 뒤 확인 알림(`INCIDENT_CLOSE_CHECK`)을 받았습니다(F-INC-10, #135). 답할 수 있는 시간은 `reopenUntilMs`입니다. */
  closeCheckRequested: boolean;
  /** 참이면 지금 로그인한 담당자에게 "도착하셨나요?"를 묻고 답을 기다리는 중입니다(F-INC-11, #135). */
  dispatchCheckPending: boolean;
}

export interface MockIncidentInit {
  /** 참이면 직전 10초 좌표의 보존 기간이 지난 사건 */
  isClipExpired?: boolean;
  type?: IncidentType;
  status?: IncidentStatus;
  timer?: EscalationPhase | null;
  /** 지금부터 다음 동작 마감까지(초). `null`이면 마감 없음 */
  dueInSec?: number | null;
  recipientName?: string;
  camera?: string | null;
  /** 참이면 서버가 WebSocket으로 알리지 않고 사건만 만듭니다(푸시로만 받는 경우 흉내) */
  silent?: boolean;
  /** 참이면 `INCIDENT_UPDATED` 대신 푸시(FCM 데이터 메시지)로 알립니다. 알림 ID가 생겨 사건 화면이 열람(`READ`)을 보고할 수 있습니다. */
  push?: boolean;
  /**
   * 사건 상세가 이 담당자의 체인 알림 ID(`myNotification`)를 주는지(기본 참: 로그인한 담당자가 알림을 받은 1차 담당자).
   * 거짓이면 아직 알림을 받지 않은 배정 담당자(예: 1차 단계의 2차 담당자)라 `null`입니다. `push`이면 푸시와 같은 알림 ID를 줍니다.
   */
  myNotification?: boolean;
  /** 참이면 재확인 전 늦은 기록(#105): 체인 단계가 없고(`step: null`, 다음 동작 `RECHECK`) 체인 알림도 없어 `myNotification`이 `null`입니다. */
  lateRecord?: boolean;
  isTest?: boolean;
  cameras?: Array<{ label: string; isTracking?: boolean }>;
  score?: number | null;
  guardian?: { isAlertEnabled: boolean; readAt?: string | null };
  staffRead?: boolean;
  /** 조치. `actedAgoSec`는 지금부터 몇 초 전에 조치했는지(기본 60) */
  action?: { actionType: ActionType; by: "SELF" | "OTHER"; actedAgoSec?: number } | null;
  close?: { closeMethod: CloseMethod; linkedIncidentId?: string | null } | null;
  emergencyCall?: { isAccepted: boolean; trigger?: EmergencyCallTrigger } | null;
  lateBySec?: number | null;
  /** 알림 방식. 기본은 누움 확인(`LYING_LONG`)이 `CONFIRM_ONLY`, 그 밖은 `CHAIN` */
  escalationMode?: EscalationMode;
  /** 누움 확인 사건이 누운 지 몇 분째인지(기본 12) */
  lyingMinutes?: number;
  /** 참이면 복구 뒤 이어 간 사건 */
  resumed?: boolean;
  canAct?: boolean;
  assignees?: Array<{ order: 1 | 2; name: string }>;
  addressError?: boolean;
  /** 지금부터 대응 중 열람이 끝나기까지(초). 사건이 끝난 뒤에만 뜻이 있습니다. */
  contactViewInSec?: number | null;
  /** 오탐으로 끝난 사건에서 지금부터 "119 신고"를 누를 수 있는 시간이 끝나기까지(초). 기본은 오탐이면 mock의 `MOCK_REOPEN_WINDOW_SEC` */
  reopenInSec?: number | null;
  /** 대상자 ID. 같은 대상자의 사건을 여럿 만들거나 대시보드의 대상자와 맞출 때(기본은 사건마다 다른 대상자) */
  recipientId?: string;
  /** 감지한 지 몇 초가 지났는지(기본 0). 사건 목록의 최신순·기간 거르기를 볼 때 씁니다. */
  detectedAgoSec?: number;
  /** 결과 분류(기본 없음) */
  outcome?: IncidentOutcome | null;
  /** 사건 보고서(기본 없음). `ST-031`의 "사건 보고서 보기"(#1001)를 볼 때 씁니다. */
  report?: IncidentDetail["report"];
  /** 오탐 사유(기본 없음) */
  falseAlarmReason?: FalseAlarmReason | null;
  /** 거짓이면 배정되지 않은 대상자의 사건(기본 참) */
  isAssigned?: boolean;
  /** 지금부터 실시간 열람이 끝나기까지(초). 기본은 열람 시간 없음(`null`) */
  liveInSec?: number | null;
  /** 참이면 로그인한 담당자가 닫은 뒤 확인 알림을 받은 사건(기본 거짓) */
  closeCheckRequested?: boolean;
  /** 참이면 로그인한 담당자에게 "도착하셨나요?"를 묻고 답을 기다리는 사건(기본 거짓) */
  dispatchCheckPending?: boolean;
}

export interface MockIncidents {
  /** 새 사건을 만들고 `INCIDENT_UPDATED`(`isNew`: true)를 내보냅니다. */
  create(init?: MockIncidentInit): MockIncident;
  /** 사건을 바꾸고 `INCIDENT_UPDATED`(`isNew`: false)를 내보냅니다. */
  update(id: string, patch: Partial<Omit<MockIncident, "id" | "recipientId">>, options?: { silent?: boolean }): void;
  /** 사건을 조치로 끝냅니다. 119 전환(`ESCALATED_119`)은 끝난 것이 아니므로 `update`로 바꿉니다. */
  close(id: string, status: Extract<IncidentStatus, "RESOLVED" | "DISMISSED">): void;
  /** 사건 상세 조회를 서버 오류로 만듭니다(상세를 못 받아도 창이 뜨는지 확인). */
  failDetail(on: boolean): void;
  /** 사건 상세 응답을 붙들어 두고(내용은 요청 시점 그대로), `releaseDetail`로 한꺼번에 돌려줍니다(늦게 도착하는 응답 흉내). */
  holdDetail(): void;
  releaseDetail(): void;
  /** 지금 사건 값(결과 분류 저장 확인 등). 없으면 `undefined` */
  get(id: string): MockIncident | undefined;
  /** 다음 결과 분류 저장(`PUT /incidents/{id}/outcome`)을 이 오류 코드로 거절합니다. `null`이면 되돌립니다. */
  rejectOutcome(code: ErrorCode | null): void;
  /** 다음 오탐 취소(`POST /incidents/{id}/reopenings`) 한 번을 이 오류로 거절합니다(`null`이면 거절하지 않음). */
  rejectReopen(code: ErrorCode | null): void;
  /** 결과 분류 저장 응답을 붙들어 두고(저장 중 화면 확인), `releaseOutcome`으로 돌려줍니다. */
  holdOutcome(): void;
  releaseOutcome(): void;
}

/** 서버가 기록한 조치 한 건 */
export interface MockActionRecord {
  clientRequestId: string;
  incidentId: string;
  actionType: ActionType;
  /** 사건을 끝내지 않는 조치(낙상 체인 전환)는 null */
  closeMethod: CloseMethod | null;
  memo: string | null;
}

export interface MockServer {
  fetch: typeof fetch;
  /** 서버가 받은 요청 기록(메서드와 `/api/v1` 뒤 경로). 열람 보고 같은 호출이 없는지 확인할 때 씁니다. */
  requests: Array<{ method: string; path: string }>;
  /** 준비 중 대상자가 목록에 있는지 정합니다(기본은 있음). 운영 중이 되어 목록에서 빠지는 것을 흉내 냅니다(#956). */
  setPreparingRecipients(on: boolean): void;
  incidents: MockIncidents;
  /** 보고서 mock(`SW-020`·`SW-030`). 서버가 받은 승인 요청 ID가 `reports.approvals`에 쌓입니다. */
  reports: ReportMock;
  /** 관리자의 가입 승인·반려(`AD-020`) 흉내(#87). `PENDING`이 아닌 계정이면 거짓 */
  decideSignup(loginId: string, decision: SignupDecision): boolean;
  /** 사용자 WebSocket 흉내. 구독자가 있는 동안 "연결된" 것으로 칩니다. 구독자가 처음 생길 때(연결) 인증됨 알림(`AUTH_RESULT` 흉내)을 한 번 냅니다. */
  realtime: RealtimeSource;
  realtimeSubscribers(): number;
  /** 연결이 끊긴 것으로 칩니다. 끊긴 동안의 `INCIDENT_UPDATED`는 구독자에게 가지 않고 다시 오지도 않습니다(푸시는 따로). */
  dropRealtime(): void;
  /** 서버가 실시간 열람을 닫은 것(`LIVE_CLOSED`)으로 칩니다. 연결이 끊긴 동안에는 보내지 않습니다. */
  emitLiveClosed(incidentId: string, reason: LiveClosedReason): void;
  /** 구독 중인 사건에 실시간 좌표를 보냅니다(`SKELETON_FRAME`). 구독하지 않은 사건이면 받지 않습니다. */
  emitFrame(frame: LiveFrame): void;
  /** 지금 사건 채널을 구독 중인 사건과 쓴 티켓(시험용) */
  liveSubscriptions(): Map<string, string>;
  /** 다음 실시간 열람 토큰 요청(`POST /incidents/{id}/live-tokens`)을 붙들어 두고(누른 뒤 기다리는 화면 확인), `releaseLiveTokens`로 돌려줍니다. */
  holdLiveTokens(): void;
  releaseLiveTokens(): void;
  /** 끊긴 연결이 다시 이어지고 인증됩니다(`AUTH_RESULT` 흉내): 인증됨 알림을 냅니다. */
  restoreRealtime(): void;
  /** 연결된 채로 다시 인증된 것으로 칩니다(토큰을 바꿔 `AUTH`를 다시 보낸 경우). */
  emitAuthenticated(): void;
  /** 열람·도착 보고(`POST /notifications/{id}/events`)로 서버가 받은 것 */
  notificationEvents: Array<{ notificationId: string; status: string }>;
  /** 다음 `count`번의 열람·도착 보고를 서버 오류(500)로 돌려줍니다(다시 보내는지 확인). */
  failNextNotificationEvents(count: number): void;
  /** 알림 문구 조회(`GET /notifications/{id}`)로 서버가 받은 알림 ID 순서 */
  notificationContentRequests: string[];
  /** 다음 `count`번의 알림 문구 조회를 서버 오류(500)로 돌려줍니다. */
  failNextNotificationContent(count: number): void;
  /** 서버가 기록한 조치(같은 요청 ID로 다시 온 것은 처음 한 번만 남습니다) */
  actions: MockActionRecord[];
  /** 서버가 받은 조치 요청 전부(다시 보낸 것 포함). 재시도가 같은 요청 ID로 갔는지 볼 때 씁니다. */
  actionAttempts: Array<{ incidentId: string; clientRequestId: string | null; actionType: string | null; closeMethod: string | null }>;
  /** 모의 119 접수가 생긴 사건 ID들(조치로 생긴 것) */
  calls119: string[];
  /** 서버가 저장한 닫은 뒤 확인·도착 확인의 답(#135). 같은 요청 ID로 다시 온 닫은 뒤 확인은 처음 한 번만 남습니다. */
  checkReplies: Array<{ incidentId: string; kind: "CLOSE_CHECK" | "DISPATCH_CHECK"; reply: string }>;
  /** 다음 `count`번의 닫은 뒤 확인·도착 확인 답을 서버 오류(500)로 돌려줍니다(재시도 확인). */
  failNextCheckReplies(count: number): void;
  /**
   * 다음 `count`번의 조치 요청을 서버 오류(500)로 돌려줍니다.
   * `recorded`가 참이면 조치를 기록한 뒤 응답만 오류로 돌려줍니다(응답을 잃은 경우). 다시 보내도 1건이어야 합니다.
   */
  failNextActions(count: number, options?: { recorded?: boolean }): void;
  /** 조치 요청 응답을 붙들어 두고 `releaseActions`로 돌려줍니다(저장 중, 늦게 도착하는 응답 흉내). */
  holdActions(): void;
  releaseActions(): void;
  /** 다음 `count`번의 사건 목록 요청을 서버 오류(500)로 돌려줍니다. */
  failNextLists(count: number): void;
  /** 사건 목록 응답을 붙들어 두고(내용은 요청 시점 그대로) `releaseLists`로 돌려줍니다(늦게 도착하는 응답 흉내). */
  holdLists(): void;
  releaseLists(): void;
  /** 문서 API(`POST /documents` 등)로 서버가 받은 것(#157) */
  documents: MockDocuments;
  /** 안부확인 API(`GET /visit-log-schema`, `/visit-logs`)의 기록과 정의 바꾸기(#138) */
  visitLogs: MockVisitLogs;
  /** 앱이 켜져 있을 때 받는 푸시(FCM 데이터 메시지) 흉내 */
  push: PushSource;
  emitPush(data: FcmNotificationData): void;
  /** 발급된 접근 토큰을 모두 만료시킵니다(갱신 흐름 확인용). */
  expireAccessTokens(): void;
  /** 갱신 토큰을 폐기합니다(로그인이 풀리는 흐름 확인용). */
  revokeRefreshTokens(): void;
}

interface RefreshRecord {
  accountIndex: number;
  expiresAt: number;
}

function loadRecords(persistence?: Persistence): Array<[string, RefreshRecord]> {
  try {
    const raw = persistence?.read();
    return raw ? (JSON.parse(raw) as Array<[string, RefreshRecord]>) : [];
  } catch {
    return [];
  }
}

/** 조치로 끝나지 않은 사건 상태(긴급 창의 `isActiveStatus`와 같은 뜻) */
const OPEN_STATUSES: ReadonlySet<IncidentStatus> = new Set<IncidentStatus>(["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING", "ESCALATED_119"]);

/** 지금 보는 사람이 이 사건에 조치한 본인인지 */
function actedBy(incident: MockIncident, viewerId: string): boolean {
  if (!incident.action) return false;
  return incident.action.actedById ? incident.action.actedById === viewerId : incident.action.by === "SELF";
}

/**
 * 서버가 하는 열람 범위 판단을 흉내 냅니다(사건 상세와 사건 목록이 같은 판단을 씁니다).
 * 진행 중이면 대응 화면, 현장 대응·119 신고로 끝난 사건은 1·2차 담당자에게 열람 시간 동안만 대응 화면(`contactViewUntil`까지),
 * 다른 담당자가 오탐으로 끝낸 사건은 사건 기록이지만, 119 신고를 누를 수 있는 시간 동안 1·2차에게 `canAct`와 `call119Until`을 줍니다
 * (서버 #130과 같음. 명세 03 F-INC-02 "오탐으로 끝난 사건은 바로 `ST-031`"). 그 밖에는 사건 기록입니다.
 */
function accessOf(incident: MockIncident, viewerId: string, nowMs: number) {
  const open = OPEN_STATUSES.has(incident.status);
  const isActor = actedBy(incident, viewerId);
  const until = isActor ? incident.contactViewUntilMs : incident.contactViewBaseUntilMs;
  const respondingAfterClose = !open && incident.canAct && until !== null && until > nowMs;
  // 오탐 취소(#179)로 이미 새 사건을 만든 사건은 119 신고·오탐 취소를 모두 받지 않습니다(서버와 같음).
  const withinReopen =
    incident.status === "DISMISSED" &&
    incident.action?.actionType === "FALSE_ALARM" &&
    incident.canAct &&
    incident.close?.linkedIncidentId == null &&
    incident.reopenUntilMs !== null &&
    incident.reopenUntilMs > nowMs;
  const reopenOpen = withinReopen && !isActor;
  /** "오탐 취소"는 오탐을 누른 본인을 포함한 1·2차입니다(F-INC-09 1번). */
  const canReopen = withinReopen;
  const view: "RESPONSE" | "RECORD" = open || respondingAfterClose ? "RESPONSE" : "RECORD";
  const contactViewUntil = respondingAfterClose ? new Date(until!).toISOString() : null;
  return { open, isActor, until, respondingAfterClose, reopenOpen, canReopen, view, contactViewUntil };
}

/** 목록 정렬 키 안의 숫자 칸 폭. 문자열로 견줘도 숫자 순서가 되게 0으로 채웁니다. */
const KEY_WIDTH = 15;
const MAX_KEY_MS = 10 ** KEY_WIDTH - 1;
const padKey = (n: number) => String(Math.max(0, Math.trunc(n))).padStart(KEY_WIDTH, "0");

export function createMockServer(options: MockServerOptions): MockServer {
  const cookieJar = options.cookieJar ?? createMemoryCookieJar();
  const now = options.now ?? (() => new Date());
  /** 이 mock 서버의 계정 목록. 가입하면 늘고 승인·반려·재신청으로 상태가 바뀝니다(고정 계정 표는 바꾸지 않음). */
  const accounts: MockAccount[] = MOCK_ACCOUNTS.map((a) => ({ ...a, me: { ...a.me } }));
  let seq = 0;
  /** 접근 토큰 → 계정 번호와 만료 시각 */
  // 접근 토큰에는 발급 때의 역할을 담습니다. 서버처럼 계정 역할이 바뀌면 그 토큰은 401 `AUTH_TOKEN_INVALID`입니다(`backend/api/src/auth/access.ts`).
  const accessTokens = new Map<string, { accountIndex: number; role: string; expiresAt: number }>();
  /** 갱신 토큰 → 계정 번호와 만료 시각 */
  const refreshTokens = new Map<string, RefreshRecord>(loadRecords(options.persistence));
  const persist = () => options.persistence?.write(JSON.stringify([...refreshTokens]));

  const requests: MockServer["requests"] = [];
  const incidentMap = new Map<string, MockIncident>();
  /** 알림 ID → 사건 ID (열람 보고가 어느 사건의 것인지) */
  const notificationIncident = new Map<string, string>();
  const notificationEvents: MockServer["notificationEvents"] = [];
  /** 알림함에서 읽음으로 보고한 알림 ID(`READ`). 읽지 않은 수와 목록의 읽음 여부가 이것을 따릅니다. */
  const inboxRead = new Set<string>();
  let notificationEventFailures = 0;
  const notificationContentRequests: string[] = [];
  let notificationContentFailures = 0;
  const realtimeListeners = new Set<(update: IncidentUpdate) => void>();
  const authListeners = new Set<() => void>();
  const liveClosedListeners = new Set<(closed: LiveClosed) => void>();
  let heldLiveTokens: Array<() => void> | null = null;
  let realtimeConnected = true;
  let liveTicketSeq = 0; // 열람 토큰마다 다른 1회용 티켓
  const frameListeners = new Set<(frame: LiveFrame) => void>();
  const liveSubs = new Map<string, string>();
  const pushListeners = new Set<(data: FcmNotificationData) => void>();
  let incidentSeq = 0;
  let detailFails = false;
  let held: Array<() => void> | null = null;
  const actions: MockActionRecord[] = [];
  const actionAttempts: MockServer["actionAttempts"] = [];
  const calls119: string[] = [];
  const checkReplies: MockServer["checkReplies"] = [];
  const closeCheckResults = new Map<string, { incidentId: string; status: IncidentStatus; reply: string; repliedAt: string }>();
  let checkReplyFailures = 0;
  /** 요청 ID → 처음 돌려준 응답(같은 요청 ID가 다시 오면 그대로 돌려줍니다) */
  /** 요청 ID별 처음 결과(멱등). 서버가 요청 ID를 저장 때의 사람·사건과 함께 기억하는 것을 흉내 냅니다. */
  const actionResults = new Map<string, { viewerId: string; data: ActionResponse }>();
  let actionFailures: { count: number; recorded: boolean } = { count: 0, recorded: false };
  let heldActions: Array<() => void> | null = null;
  let listFailures = 0;
  let listHeld: Array<() => void> | null = null;

  const traceId = () => `mock-trace-${++seq}`;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const ok = (data: unknown, status = 200) => json(status, { data, meta: { traceId: traceId() } });
  const fail = (code: ErrorCode, details: unknown = null) =>
    json(ERRORS[code].httpStatus, { error: { code, message: ERRORS[code].message, details, traceId: traceId() } });
  /** 사회복지사의 대상자 목록·등록·수정(`SW-050`·`SW-051`, #485). 처음 목록은 대시보드의 대상자입니다. */
  const managedRecipients = createManagedRecipientsMock({ ok, fail, seed: () => mockDashboard(now()) });
  /** `ST-040`의 보호자·대상자 폰·감지 폰 관리(#958). 배정은 대시보드에 있거나 이 mock에서 등록한 대상자입니다. */
  const recipientManage = createRecipientManageMock({
    ok,
    fail,
    now,
    roleOf: (req) => {
      const auth = authenticate(req);
      return auth instanceof Response ? auth : auth.account.me.role;
    },
    isAssigned: (recipientId) => mockDashboard(now()).some((r) => r.id === recipientId) || managedRecipients.has(recipientId),
  });

  /** 준비 중 대상자가 있는지(시험에서 끕니다). 운영 중이 되면 서버 목록에서 빠지는 것을 흉내 냅니다(#956). */
  let preparingRecipientsOn = true;

  const reports = createReportMock({ authenticate, json, traceId, fail, now });

  /**
   * 대시보드(`GET /recipients?view=dashboard`, 명세 06장 8-4): 고정 대상자 목록에 끝나지 않은 mock 사건을 얹습니다(서버 #161과 같은 규칙).
   * 낙상·도움 요청은 위험, 누움 확인 요청은 주의입니다. 목록에 없는 대상자의 사건은 그 사건의 대상자 줄을 더합니다.
   * 상단 요약의 검토 대기 보고서 수는 홈 요약과 같은 값을 씁니다.
   */
  function dashboardView(): { items: DashboardItem[]; summary: DashboardSummary } {
    const items = new Map(mockDashboard(now()).map((item) => [item.id, { ...item, badges: [...item.badges] }]));
    const open = [...incidentMap.values()].filter((incident) => OPEN_STATUSES.has(incident.status));
    // 최근에 감지한 것부터 보고, 낙상·도움 요청이 누움 확인 요청보다 진행 중 사건으로 앞섭니다.
    open.sort((a, b) => Number(a.type === "LYING_LONG") - Number(b.type === "LYING_LONG") || Date.parse(b.detectedAt) - Date.parse(a.detectedAt));
    for (const incident of open) {
      const item: DashboardItem = items.get(incident.recipientId) ?? {
        id: incident.recipientId,
        name: incident.recipientName,
        level: "NORMAL",
        badges: [],
        lastMotionAt: null,
        hasVisitLogToday: false,
        devices: { total: 1, offline: 0, tooDark: 0 },
        activeIncident: null,
      };
      const isLying = incident.type === "LYING_LONG";
      const badge: DashboardBadge = isLying
        ? "LYING_CHECK"
        : incident.status === "RECOVERY_PENDING"
          ? "RECOVERY_PENDING"
          : incident.status === "ESCALATED_119"
            ? "ESCALATED_119"
            : incident.timer === "UNOBSERVED"
              ? "INCIDENT_UNOBSERVED"
              : "INCIDENT_ACTIVE";
      if (!item.badges.includes(badge)) item.badges.unshift(badge);
      item.level = isLying ? (item.level === "DANGER" ? "DANGER" : "CAUTION") : "DANGER";
      item.activeIncident ??= { id: incident.id, type: incident.type, status: incident.status, nextPhase: incident.timer };
      items.set(item.id, item);
    }
    const list = [...items.values()];
    return {
      items: list,
      summary: {
        activeIncidents: open.filter((incident) => incident.type !== "LYING_LONG").length,
        lyingChecks: open.filter((incident) => incident.type === "LYING_LONG").length,
        pendingReports: MOCK_HOME_SUMMARY.pendingReports,
        offlineDevices: list.reduce((sum, item) => sum + item.devices.offline, 0),
      },
    };
  }

  function issueAccessToken(accountIndex: number) {
    const expiresAt = now().getTime() + options.accessTokenTtlSec * 1000;
    const token = `mock-access-${++seq}`;
    accessTokens.set(token, { accountIndex, role: accounts[accountIndex]!.me.role, expiresAt });
    return { token, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** 갱신 토큰의 유효기간을 지금에서 다시 잡습니다(F-AUTH-04). 값은 갱신할 때마다 `refresh`가 바꿉니다. */
  function slideRefresh(token: string, record: RefreshRecord) {
    record.expiresAt = now().getTime() + options.refreshTokenTtlSec * 1000;
    queueMicrotask(persist);
    return new Date(record.expiresAt).toISOString();
  }

  function authenticate(req: Request): { account: MockAccount } | Response {
    const token = req.headers.get("Authorization")?.replace(/^Bearer /, "");
    const record = token ? accessTokens.get(token) : undefined;
    if (!record) return fail("AUTH_TOKEN_INVALID");
    if (record.expiresAt <= now().getTime()) return fail("AUTH_TOKEN_EXPIRED");
    const account = accounts[record.accountIndex];
    if (!account || account.me.role !== record.role) return fail("AUTH_TOKEN_INVALID");
    return { account };
  }

  /** 접근 토큰의 계정 번호. 가입 mock이 본인 계정을 고칠 때 씁니다. */
  function authenticateIndex(req: Request): number | Response {
    const auth = authenticate(req);
    return auth instanceof Response ? auth : accounts.indexOf(auth.account);
  }

  async function login(req: Request): Promise<Response> {
    const body = (await req.json().catch(() => null)) as Partial<LoginRequest> | null;
    if (!body?.loginId || !body.password) {
      return fail("VALIDATION_FAILED", {
        fields: [
          ...(body?.loginId ? [] : [{ field: "loginId", reason: "REQUIRED" }]),
          ...(body?.password ? [] : [{ field: "password", reason: "REQUIRED" }]),
        ],
      });
    }
    const accountIndex = accounts.findIndex((a) => a.loginId === body.loginId);
    const account = accounts[accountIndex];
    // ID가 틀린 것과 비밀번호가 틀린 것을 구분하지 않습니다.
    if (!account) return fail("AUTH_INVALID_CREDENTIALS");
    if (account.reject === "LOCKED") return fail("AUTH_LOGIN_LOCKED", { retryAfterSec: MOCK_LOCK_RETRY_AFTER_SEC });
    if (account.reject === "ADMIN") return fail("AUTH_ROLE_FORBIDDEN");
    if (account.reject === "SUSPENDED") return fail("AUTH_ACCOUNT_NOT_ACTIVE");

    const refreshToken = `mock-refresh-${++seq}`;
    const record: RefreshRecord = { accountIndex, expiresAt: 0 };
    refreshTokens.set(refreshToken, record);
    persist();
    const refreshTokenExpiresAt = slideRefresh(refreshToken, record);
    const access = issueAccessToken(accountIndex);
    const delivery = body.tokenDelivery === "BODY" ? "BODY" : "COOKIE";
    if (delivery === "COOKIE") cookieJar.set(refreshToken);
    return ok({
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt,
      refreshToken: delivery === "BODY" ? refreshToken : null,
      refreshTokenExpiresAt,
      accountStatus: account.me.status,
      mustChangePassword: account.mustChangePassword ?? false,
    });
  }

  async function refresh(req: Request): Promise<Response> {
    const body = (await req.json().catch(() => null)) as { refreshToken?: string } | null;
    const token = body?.refreshToken ?? cookieJar.get() ?? undefined;
    // 쿠키로 부르는 요청은 위조 대책 헤더를 검사합니다(F-AUTH-04).
    if (!body?.refreshToken && req.headers.get("X-Requested-With") !== "carenote-web") return fail("AUTH_TOKEN_INVALID");
    const record = token ? refreshTokens.get(token) : undefined;
    // 새로 고친 뒤 mock 서버가 다시 만들어지면 그 전에 가입한 계정은 없습니다.
    if (!token || !record || record.expiresAt <= now().getTime() || !accounts[record.accountIndex]) return fail("AUTH_TOKEN_INVALID");
    // 갱신할 때마다 새 값으로 바꾸고 직전 값은 지웁니다(부록 B 335번). 유예 시간·세션 묶음 폐기는 실제 서버만 합니다.
    const next = `mock-refresh-${++seq}`;
    refreshTokens.delete(token);
    refreshTokens.set(next, record);
    const refreshTokenExpiresAt = slideRefresh(next, record);
    if (!body?.refreshToken) cookieJar.set(next);
    const access = issueAccessToken(record.accountIndex);
    return ok({ accessToken: access.token, accessTokenExpiresAt: access.expiresAt, refreshToken: body?.refreshToken ? next : null, refreshTokenExpiresAt });
  }

  async function logout(req: Request): Promise<Response> {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const token = cookieJar.get();
    if (token) refreshTokens.delete(token);
    cookieJar.set(null);
    const body = (await req.json().catch(() => null)) as { refreshToken?: string } | null;
    if (body?.refreshToken) refreshTokens.delete(body.refreshToken);
    persist();
    return ok(null);
  }

  function emitPushData(data: FcmNotificationData) {
    for (const listener of [...pushListeners]) listener(data);
  }

  function emitUpdate(incident: MockIncident, isNew: boolean) {
    const update: IncidentUpdate = {
      incidentId: incident.id,
      status: incident.status,
      step: incident.step,
      isNew,
      updatedAt: now().toISOString(),
    };
    if (!realtimeConnected) return;
    for (const listener of [...realtimeListeners]) listener(update);
  }

  function emitAuthenticated() {
    for (const listener of [...authListeners]) listener();
  }

  const incidents: MockIncidents = {
    create(init = {}) {
      const n = ++incidentSeq;
      const type = init.type ?? "FALL";
      // 도움 요청은 만들 때부터 119(모의)로 넘어간 상태이고 다음 동작은 취소 유예입니다(명세 01장 4-1).
      const status = init.status ?? (type === "HELP_REQUEST" ? "ESCALATED_119" : "NOTIFYING_1ST");
      const dueInSec = init.dueInSec === undefined ? 60 : init.dueInSec;
      const incident: MockIncident = {
        id: `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
        recipientId: init.recipientId ?? `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
        type,
        status,
        timer:
          init.timer === undefined
            ? init.lateRecord
              ? "RECHECK"
              : status === "RECOVERY_PENDING"
              ? "CLOSE_CHECK"
              : type === "HELP_REQUEST"
                ? "HELP_GRACE"
                : "READ"
            : init.timer,
        step: init.lateRecord ? null : status === "NOTIFYING_2ND" ? 2 : 1,
        dueAt: dueInSec === null ? null : new Date(now().getTime() + dueInSec * 1000).toISOString(),
        detectedAt: new Date(now().getTime() - (init.detectedAgoSec ?? 0) * 1000).toISOString(),
        recipientName: init.recipientName ?? "홍○○",
        camera: init.camera === undefined ? "거실" : init.camera,
        notificationId: init.push ? `30000000-0000-4000-8000-${String(n).padStart(12, "0")}` : null,
        myNotificationId: init.push ? `30000000-0000-4000-8000-${String(n).padStart(12, "0")}` : init.myNotification !== false && !init.lateRecord ? `31000000-0000-4000-8000-${String(n).padStart(12, "0")}` : null,
        isTest: init.isTest ?? false,
        cameras: init.cameras ? init.cameras.map((c) => ({ label: c.label, isTracking: c.isTracking === true })) : null,
        score: init.score === undefined ? 82 : init.score,
        staffRead: init.staffRead ?? false,
        guardian: { isAlertEnabled: init.guardian?.isAlertEnabled ?? false, readAt: init.guardian?.readAt ?? null },
        action: init.action
          ? { actionType: init.action.actionType, by: init.action.by, actedAt: new Date(now().getTime() - (init.action.actedAgoSec ?? 60) * 1000).toISOString() }
          : null,
        close: init.close ? { closeMethod: init.close.closeMethod, linkedIncidentId: init.close.linkedIncidentId ?? null } : null,
        emergencyCall: init.emergencyCall ?? null,
        lateBySec: init.lateBySec ?? null,
        resumedAt: init.resumed ? now().toISOString() : null,
        recovery: null,
        escalationMode: init.escalationMode ?? (init.type === "LYING_LONG" ? "CONFIRM_ONLY" : "CHAIN"),
        lyingMinutes: init.lyingMinutes ?? 12,
        isClipExpired: init.isClipExpired ?? false,
        canAct: init.canAct ?? true,
        assignees: init.assignees ?? [
          { order: 1, name: "김○○" },
          { order: 2, name: "이○○" },
        ],
        addressError: init.addressError ?? false,
        contactViewUntilMs: init.contactViewInSec == null ? null : now().getTime() + init.contactViewInSec * 1000,
        contactViewBaseUntilMs: init.contactViewInSec == null ? null : now().getTime() + init.contactViewInSec * 1000,
        extendCount: 0,
        reopenedFromId: null,
        report: init.report ?? null,
        reopenUntilMs:
          init.reopenInSec !== undefined
            ? init.reopenInSec === null
              ? null
              : now().getTime() + init.reopenInSec * 1000
            : init.action?.actionType === "FALSE_ALARM"
              ? now().getTime() - (init.action.actedAgoSec ?? 60) * 1000 + MOCK_ACTION_RULES.reopenWindowSec * 1000
              : null,
        outcome: init.outcome ?? null,
        falseAlarmReason: init.falseAlarmReason ?? null,
        isAssigned: init.isAssigned ?? true,
        liveExpiresAtMs: init.liveInSec == null ? null : now().getTime() + init.liveInSec * 1000,
        liveExtendCount: 0,
        closeCheckRequested: init.closeCheckRequested ?? false,
        dispatchCheckPending: init.dispatchCheckPending ?? false,
      };
      incidentMap.set(incident.id, incident);
      if (incident.myNotificationId) notificationIncident.set(incident.myNotificationId, incident.id);
      if (init.push) {
        // 푸시(FCM 데이터 메시지)로 알립니다. 사건 ID와 알림 ID만 싣고 이름·주소는 싣지 않습니다(명세 06장 6).
        notificationIncident.set(incident.notificationId!, incident.id);
        if (!init.silent) {
          emitPushData({ notificationId: incident.notificationId!, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId: incident.id });
        }
      } else if (!init.silent) emitUpdate(incident, true);
      return incident;
    },
    update(id, patch, options = {}) {
      const incident = incidentMap.get(id);
      if (!incident) return;
      Object.assign(incident, patch);
      if (patch.status === "NOTIFYING_2ND") incident.step = 2;
      // 2차로 넘어가며 이 담당자에게 새 체인 알림이 간 것을 흉내 낼 때(#405)
      if (patch.myNotificationId) notificationIncident.set(patch.myNotificationId, incident.id);
      if (!options.silent) emitUpdate(incident, false);
    },
    close(id, status) {
      this.update(id, { status, timer: null });
    },
    failDetail(on) {
      detailFails = on;
    },
    holdDetail() {
      held = [];
    },
    releaseDetail() {
      const waiting = held ?? [];
      held = null;
      for (const release of waiting) release();
    },
    get(id) {
      return incidentMap.get(id);
    },
    rejectOutcome(code) {
      outcomeRejection = code;
    },
    rejectReopen(code) {
      reopenRejection = code;
    },
    holdOutcome() {
      heldOutcome ??= [];
    },
    releaseOutcome() {
      const waiting = heldOutcome ?? [];
      heldOutcome = null;
      for (const release of waiting) release();
    },
  };

  /**
   * 사건 상세 응답. 보호자에게는 이름만 있는 요약(카메라·마감 시각 없음)을 줍니다(명세 06장 3-4).
   * 담당자에게는 서버가 하는 판단을 흉내 냅니다: 진행 중이면 대응 화면, 현장 대응·119 신고로 끝난 사건은 1·2차 담당자에게 열람 시간 동안만
   * 대응 화면(주소·전화번호 포함)이고, 그 밖에는 사건 기록(주소·전화번호를 응답에 넣지 않음)입니다.
   * 열람 시간 10분·연장 30분·최대 2번은 서버의 `incident.contact_view_*` 값을 흉내 낸 mock 전용 값입니다.
   */
  /** 사건별 타임라인 메모(`POST /incidents/{id}/timeline-notes`, #178). 서버의 `incident_notes`를 흉내 냅니다. */
  const timelineNotes = new Map<string, Array<{ at: string; kind: "NOTE"; source: "INPUT"; detail: { text: string } }>>();
  /** mock 서버에 없는 사건(보고서 화면에서만 쓰는 사건)의 감지 시각 */
  const MOCK_TIMELINE_DETECTED_AT = "2026-12-09T15:20:00+09:00";

  /**
   * `GET /incidents/{id}/timeline`: 사건 타임라인(06장 8-6). 감지 줄과 조치 줄(있으면), 메모 줄을 시간순으로 줍니다.
   * 배정되지 않은 사건은 404, 보호자는 403입니다. mock 서버에 없는 사건은 보고서 화면용으로 감지 줄과 메모만 줍니다.
   */
  function incidentTimeline(req: Request, id: string): Response {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    if (auth.account.me.role === "GUARDIAN") return fail("AUTH_ROLE_FORBIDDEN");
    const incident = incidentMap.get(id);
    if (incident && !incident.isAssigned) return fail("RESOURCE_NOT_FOUND");
    const detectedAt = incident?.detectedAt ?? MOCK_TIMELINE_DETECTED_AT;
    const rows = [
      { at: detectedAt, kind: "DETECTED", source: "AUTO", detail: { deviceLabel: incident?.camera ?? "거실" } },
      { at: detectedAt, kind: "PUSH_SENT", source: "AUTO", detail: { step: 1 } },
      ...(timelineNotes.get(id) ?? []),
    ];
    return ok(rows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)));
  }

  /** `POST /incidents/{id}/timeline-notes`: 메모 추가(배정된 담당자만, 글 1~500자). 응답은 메모 한 줄이고 상태 201입니다. */
  async function addTimelineNote(req: Request, id: string): Promise<Response> {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const role = auth.account.me.role;
    if (role !== "CARE_WORKER" && role !== "SOCIAL_WORKER") return fail("AUTH_ROLE_FORBIDDEN");
    const incident = incidentMap.get(id);
    if (incident && !incident.isAssigned) return fail("RESOURCE_NOT_FOUND");
    const body = (await req.json().catch(() => null)) as { text?: unknown } | null;
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    if (text === "" || text.length > 500) return fail("VALIDATION_FAILED");
    const entry = { at: now().toISOString(), kind: "NOTE" as const, source: "INPUT" as const, detail: { text } };
    timelineNotes.set(id, [...(timelineNotes.get(id) ?? []), entry]);
    return ok(entry, 201);
  }

  /** `GET /incidents/{id}/clips`: 직전 10초 좌표. 도움 요청은 좌표가 없습니다. */
  function incidentClips(req: Request, id: string): Response {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const incident = incidentMap.get(id);
    if (!incident) return fail("RESOURCE_NOT_FOUND");
    if (!incident.isAssigned) return fail("RESOURCE_NOT_FOUND");
    const labels = incident.cameras?.map((c) => c.label) ?? (incident.camera ? [incident.camera] : []);
    const cameras = labels.map((label, i) => ({ deviceId: `40000000-0000-4000-8000-00000000000${i + 1}`, label }));
    const isExpired = incident.isClipExpired;
    const clips = isExpired || incident.type === "HELP_REQUEST" ? [] : mockClips(cameras, incident.detectedAt);
    return ok({ isExpired, expiresAt: null, clips });
  }

  function incidentDetail(req: Request, id: string): Response | Promise<Response> {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const incident = incidentMap.get(id);
    if (!incident) return fail("RESOURCE_NOT_FOUND");
    if (!incident.isAssigned) return fail("RESOURCE_NOT_FOUND");
    if (detailFails) return fail("INTERNAL_ERROR");
    const viewer = auth.account.me;
    const guardian = viewer.role === "GUARDIAN";
    const camerasList = incident.cameras
      ? incident.cameras.map((c, i) => ({ deviceId: `40000000-0000-4000-8000-00000000000${i + 1}`, label: c.label, location: "LIVING_ROOM" as const, isTracking: c.isTracking }))
      : incident.camera
        ? [{ deviceId: "40000000-0000-4000-8000-000000000001", label: incident.camera, location: "LIVING_ROOM" as const, isTracking: true }]
        : [];
    let body: IncidentSummary | IncidentDetail | GuardianIncidentDetail;
    if (guardian) {
      const action = RecordableActionType.safeParse(incident.action?.actionType);
      const latest = action.success ? { actionType: action.data, actedAt: incident.action!.actedAt } : null;
      const isClosed = incident.status === "RESOLVED" || incident.status === "DISMISSED";
      body = {
        id: incident.id,
        type: incident.type,
        status: incident.status,
        isTest: incident.isTest,
        detectedAt: incident.detectedAt,
        recipient: { id: incident.recipientId, name: incident.recipientName },
        staff: { isNotified: true, isAcknowledged: latest !== null || incident.staffRead, action: latest },
        isNoResponse: latest === null && incident.emergencyCall !== null && (incident.emergencyCall.trigger ?? "NO_RESPONSE") === "NO_RESPONSE",
        emergencyCall: incident.emergencyCall ? { result: incident.emergencyCall.isAccepted ? "ACCEPTED" : "FAILED" } : null,
        isClosed,
        isFalseAlarm: isClosed && (incident.outcome !== null ? incident.outcome === "FALSE_ALARM" : latest?.actionType === "FALSE_ALARM"),
      };
    } else {
      const nowMs = now().getTime();
      const { open, isActor, until, respondingAfterClose, reopenOpen, canReopen, view, contactViewUntil } = accessOf(incident, viewer.id, nowMs);
      const showAddress = open || respondingAfterClose;
      const canExtend = respondingAfterClose && isActor && incident.extendCount < 2 && until! - nowMs <= 10 * 60_000;
      const otherName = viewer.name === "이○○" ? "김○○" : "이○○";
      body = {
        id: incident.id,
        displayNo: `FALL-20261208-${incident.id.slice(-4)}`,
        type: incident.type,
        status: incident.status,
        escalationMode: incident.escalationMode,
        isTest: incident.isTest,
        detectedAt: incident.detectedAt,
        recipient: {
          id: incident.recipientId,
          name: incident.recipientName,
          age: 84,
          gender: "F",
          addressRegion: "가상동",
          ...(showAddress
            ? incident.addressError
              ? { addressDetail: null, addressError: true, phone: "010-0000-0000" }
              : { addressDetail: "가상로 1, 101호", phone: "010-0000-0000" }
            : {}),
        },
        cameras: camerasList,
        detection: {
          score: incident.type === "HELP_REQUEST" ? null : incident.score,
          verification: "OK",
          features: { hipDropSpeed: 1.8, torsoAngleChangeDeg: 78 },
        },
        chain: {
          step: incident.step,
          timer: incident.timer,
          dueAt: incident.dueAt,
          recheckResult: null,
          observation: { isRealtimeOk: true, postureSummary: null },
        },
        guardian: incident.guardian,
        live: liveOpen(incident, nowMs) ? { expiresAt: new Date(incident.liveExpiresAtMs!).toISOString(), isVideoAvailable: false } : null,
        action: incident.action
          ? {
              id: "50000000-0000-4000-8000-000000000001",
              actionType: incident.action.actionType,
              actedBy: isActor ? viewer.id : "00000000-0000-4000-8000-999999999999",
              actedByName: isActor ? viewer.name : otherName,
              actedAt: incident.action.actedAt,
            }
          : null,
        outcome: incident.outcome,
        falseAlarmReason: incident.falseAlarmReason,
        close: incident.close
          ? { ...incident.close, closedAt: incident.action?.actedAt ?? incident.detectedAt, closedBy: incident.action ? (isActor ? viewer.id : "00000000-0000-4000-8000-999999999999") : null }
          : null,
        emergencyCall: incident.emergencyCall ? { trigger: incident.emergencyCall.trigger ?? "NO_RESPONSE", isAccepted: incident.emergencyCall.isAccepted, acceptedAt: incident.emergencyCall.isAccepted ? incident.detectedAt : null } : null,
        lateBySec: incident.lateBySec,
        resumedAt: incident.resumedAt,
        ...(incident.recovery && incident.status === "RECOVERY_PENDING" ? { recovery: incident.recovery } : {}),
        assignees: incident.assignees,
        lying: incident.type === "LYING_LONG" ? { rule: "FLOOR" as const, since: new Date(nowMs - incident.lyingMinutes * 60_000).toISOString() } : null,
        report: incident.report,
        myNotification: incident.myNotificationId && incident.step !== null ? { id: incident.myNotificationId, step: incident.step } : null,
        myPermissions: {
          canAct: incident.canAct && (open || respondingAfterClose || reopenOpen),
          canExtendLive: liveOpen(incident, nowMs) && incident.canAct && incident.liveExtendCount < MOCK_LIVE_RULES.extendMaxCount,
          view,
          contactViewUntil,
          canExtendContactView: canExtend,
          call119Until: reopenOpen ? new Date(incident.reopenUntilMs!).toISOString() : null,
          reopenUntil: canReopen ? new Date(incident.reopenUntilMs!).toISOString() : null,
        },
        reopenedFromId: incident.reopenedFromId,
      };
    }
    const response = ok(body);
    // 붙들어 둔 동안에는 요청 시점의 내용 그대로 늦게 돌려줍니다.
    if (held) return new Promise<Response>((resolve) => held!.push(() => resolve(response)));
    return response;
  }

  /**
   * `POST /incidents/{id}/actions`: 조치 기록(명세 03 F-INC-03, 06장 3-2). 서버(#108)가 할 일을 흉내 냅니다.
   * 요청은 contracts의 `ActionRequest`로 확인하고, 응답·오류는 서버(#108, PR #286)와 같게 돌려줍니다.
   * - 같은 요청 ID는 조치를 다시 기록하지 않고 처음 `action`을 돌려줍니다(멱등). `status`는 지금 사건 상태입니다. 다른 사람·다른 사건이 쓴 요청 ID는 400.
   * - 관리자·보호자는 403 `AUTH_ROLE_FORBIDDEN`, 1·2차 담당자가 아니면 403 `INCIDENT_ACTION_NOT_ALLOWED`. 요청 형식이 틀리면 400(`VALIDATION_FAILED`, 119 신고에 종료 수단을 보내도 400).
   * - 끝난 사건이면 409(`details.status`가 현재 상태). `ESCALATED_119`에서 119 신고는 403, 현장 대응·오탐은 둘 다 `RESOLVED`.
   * - `RECOVERY_PENDING`은 종료 수단이 `VISIT`이면 현장 대응, `PHONE`·`SCREEN_ONLY`이면 오탐만 받고 어긋나면 400.
   * - 예외(조치 우선순위 119 신고 > 현장 출동 > 오탐): 현장 대응으로 끝난 뒤 열람 시간 안, 오탐으로 끝난 뒤 119 신고를 누를 수 있는 시간 안에는 119 신고를 받아 조치를 바꿉니다.
   */
  async function recordAction(req: Request, id: string): Promise<Response> {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const viewer = auth.account.me;
    const incident = incidentMap.get(id);
    if (!incident) return fail("RESOURCE_NOT_FOUND");
    const body = (await req.json().catch(() => null)) as {
      clientRequestId?: unknown;
      actionType?: unknown;
      closeMethod?: unknown;
      memo?: unknown;
    } | null;
    const requestId = typeof body?.clientRequestId === "string" && body.clientRequestId !== "" ? body.clientRequestId : null;
    actionAttempts.push({
      incidentId: id,
      clientRequestId: requestId,
      actionType: typeof body?.actionType === "string" ? body.actionType : null,
      closeMethod: typeof body?.closeMethod === "string" ? body.closeMethod : null,
    });

    // 붙들어 둔 동안에는 처리 결과를 늦게 돌려줍니다.
    const later = <T extends Response>(response: T): T | Promise<T> =>
      heldActions ? new Promise<T>((resolve) => heldActions!.push(() => resolve(response))) : response;

    // 서버는 관리자·보호자를 라우터 단계에서 `AUTH_ROLE_FORBIDDEN`으로, 1·2차가 아닌 담당자를 서비스 계층에서 `INCIDENT_ACTION_NOT_ALLOWED`로 거절합니다.
    if (viewer.role !== "CARE_WORKER" && viewer.role !== "SOCIAL_WORKER") return later(fail("AUTH_ROLE_FORBIDDEN"));
    if (!incident.isAssigned) return later(fail("RESOURCE_NOT_FOUND"));
    if (!incident.canAct) return later(fail("INCIDENT_ACTION_NOT_ALLOWED", { status: incident.status }));
    // 요청 형식은 서버와 같은 contracts 스키마로 확인합니다. 사유 코드만 싣고 입력값은 싣지 않습니다.
    const request = ActionRequest.safeParse(body);
    if (!request.success) {
      const fields = request.error.issues.map((issue) => ({ field: issue.path.join(".") || "body", reason: issue.code }));
      return later(fail("VALIDATION_FAILED", { fields }));
    }
    const { actionType: type, closeMethod, clientRequestId } = request.data;

    const earlier = actionResults.get(clientRequestId);
    if (earlier !== undefined) {
      if (earlier.viewerId !== viewer.id || earlier.data.incidentId !== id) {
        return later(fail("VALIDATION_FAILED", { fields: [{ field: "clientRequestId", reason: "already_used" }] }));
      }
      // 같은 요청 ID: `action`은 처음 것 그대로, `status`는 지금 사건 상태입니다(그 사이 119 신고로 바뀌었을 수 있음).
      return later(ok({ ...earlier.data, status: incident.status }));
    }
    const nowMs = now().getTime();
    const open = OPEN_STATUSES.has(incident.status);
    if (type === "ESCALATE_CHAIN") {
      // 누움 확인(`CONFIRM_ONLY`)의 1·2차 단계에서만 받습니다. 끝난 사건은 409, 그 밖은 403(서버 `actions.policy.ts`).
      if (!open) return later(fail("INCIDENT_ALREADY_CLOSED", { status: incident.status }));
      if (incident.escalationMode !== "CONFIRM_ONLY" || (incident.status !== "NOTIFYING_1ST" && incident.status !== "NOTIFYING_2ND")) {
        return later(fail("INCIDENT_ACTION_NOT_ALLOWED", { status: incident.status }));
      }
      actions.push({ clientRequestId, incidentId: id, actionType: type, closeMethod: null, memo: null });
      incident.escalationMode = "CHAIN";
      incident.timer = "ACTION";
      incident.dueAt = new Date(nowMs + MOCK_ACTION_RULES.actionTimeoutSec * 1000).toISOString();
      const escalated = { incidentId: id, status: incident.status, action: { id: `50000000-0000-4000-8000-${String(actions.length).padStart(12, "0")}`, actionType: type, actedBy: viewer.id, actedAt: new Date(nowMs).toISOString() } };
      actionResults.set(clientRequestId, { viewerId: viewer.id, data: escalated });
      emitUpdate(incident, false);
      return later(ok(escalated));
    }
    const answerLost = actionFailures.count > 0;
    const dropBeforeRecording = answerLost && !actionFailures.recorded;
    if (answerLost) actionFailures = { ...actionFailures, count: actionFailures.count - 1 };
    if (dropBeforeRecording) return later(fail("INTERNAL_ERROR"));

    if (incident.status === "ESCALATED_119" && type === "CALL_119") return later(fail("INCIDENT_ACTION_NOT_ALLOWED", { status: incident.status }));
    if (incident.status === "RECOVERY_PENDING") {
      const matches = type === "ON_SITE" ? closeMethod === "VISIT" : type === "FALSE_ALARM" ? closeMethod === "PHONE" || closeMethod === "SCREEN_ONLY" : true;
      if (!matches) return later(fail("VALIDATION_FAILED", { fields: [{ field: "closeMethod", reason: "invalid_for_recovery_pending" }] }));
    }

    if (!open) {
      const callOverOnSite = type === "CALL_119" && incident.status === "RESOLVED" && incident.action?.actionType === "ON_SITE" && (incident.contactViewBaseUntilMs ?? 0) > nowMs;
      const callOverFalseAlarm = type === "CALL_119" && incident.status === "DISMISSED" && incident.close?.linkedIncidentId == null && (incident.reopenUntilMs ?? 0) > nowMs;
      if (!callOverOnSite && !callOverFalseAlarm) return later(fail("INCIDENT_ALREADY_CLOSED", { status: incident.status }));
    }

    const actedAt = new Date(nowMs).toISOString();
    // `ESCALATED_119`에서 끝내면 오탐도 `RESOLVED`입니다(서버 `actions.policy.ts`).
    const status: Extract<IncidentStatus, "RESOLVED" | "DISMISSED"> = type === "FALSE_ALARM" && incident.status !== "ESCALATED_119" ? "DISMISSED" : "RESOLVED";
    const chosen: CloseMethod = type === "CALL_119" ? "CALL_119" : (closeMethod as CloseMethod);
    const memo = request.data.memo === undefined || request.data.memo === "" ? null : request.data.memo;
    actions.push({ clientRequestId, incidentId: id, actionType: type, closeMethod: chosen, memo });
    if (type === "CALL_119") {
      calls119.push(id);
      incident.emergencyCall = { isAccepted: true, trigger: "MANUAL" };
    }
    const responseData = {
      incidentId: id,
      status,
      action: { id: `50000000-0000-4000-8000-${String(actions.length).padStart(12, "0")}`, actionType: type, actedBy: viewer.id, actedAt },
    };
    actionResults.set(clientRequestId, { viewerId: viewer.id, data: responseData });
    const hadContactWindow = incident.contactViewBaseUntilMs !== null && incident.contactViewBaseUntilMs > nowMs;
    incident.status = status;
    incident.timer = null;
    incident.dueAt = null;
    incident.action = { actionType: type, by: "SELF", actedAt, actedById: viewer.id };
    incident.close = { closeMethod: chosen, linkedIncidentId: null };
    if (type === "FALSE_ALARM") {
      incident.reopenUntilMs = nowMs + MOCK_ACTION_RULES.reopenWindowSec * 1000;
      incident.contactViewUntilMs = null;
      incident.contactViewBaseUntilMs = null;
    } else {
      incident.reopenUntilMs = null;
      // 현장 대응으로 끝나 열람 시간이 남아 있을 때 119 신고로 바꾸면 그 시간을 그대로 둡니다.
      if (!hadContactWindow) {
        incident.contactViewBaseUntilMs = nowMs + MOCK_ACTION_RULES.contactViewAfterCloseSec * 1000;
        incident.contactViewUntilMs = incident.contactViewBaseUntilMs;
      }
    }
    emitUpdate(incident, false);
    return later(answerLost ? fail("INTERNAL_ERROR") : ok(responseData));
  }

  /** `POST /incidents/{id}/contact-view-extensions`: 조치한 본인만, 끝나기 10분 전부터, 최대 2번(명세 03 F-INC-02). */
  let outcomeRejection: ErrorCode | null = null;
  let heldOutcome: Array<() => void> | null = null;

  /**
   * `PUT /incidents/{id}/outcome`: 결과 분류(명세 03 F-INC-04, 서버 #160). 요청은 contracts의 `IncidentOutcomeRequest`로 확인합니다.
   * 1·2차 담당자(mock의 `canAct`)와 사회복지사만 저장하고, 끝나지 않은 사건은 409 `INCIDENT_NOT_CLOSED`입니다. 응답은 저장한 뒤의 사건 상세입니다.
   */
  async function saveOutcome(req: Request, id: string): Promise<Response> {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const viewer = auth.account.me;
    const incident = incidentMap.get(id);
    const later = (response: Response | Promise<Response>): Response | Promise<Response> =>
      heldOutcome ? new Promise<Response>((resolve) => heldOutcome!.push(() => void Promise.resolve(response).then(resolve))) : response;
    if (!incident) return later(fail("RESOURCE_NOT_FOUND"));
    if (viewer.role !== "CARE_WORKER" && viewer.role !== "SOCIAL_WORKER") return later(fail("AUTH_ROLE_FORBIDDEN"));
    if (!incident.isAssigned) return later(fail("RESOURCE_NOT_FOUND"));
    if (viewer.role === "CARE_WORKER" && !incident.canAct) return later(fail("AUTH_ROLE_FORBIDDEN"));
    if (incident.status !== "RESOLVED" && incident.status !== "DISMISSED") return later(fail("INCIDENT_NOT_CLOSED", { status: incident.status }));
    if (outcomeRejection) {
      const code = outcomeRejection;
      outcomeRejection = null;
      return later(fail(code, code === "INCIDENT_NOT_CLOSED" ? { status: incident.status } : null));
    }
    const request = IncidentOutcomeRequest.safeParse(await req.json().catch(() => null));
    if (!request.success) {
      return later(fail("VALIDATION_FAILED", { fields: request.error.issues.map((issue) => ({ field: issue.path.join(".") || "body", reason: issue.code })) }));
    }
    incident.outcome = request.data.outcome;
    incident.falseAlarmReason = request.data.falseAlarmReason;
    return later(incidentDetail(req, id));
  }

  /** `GET /recipients/{id}/assignments`: 지금 로그인한 담당자의 배정 한 줄만 흉내 냅니다(그 대상자의 사건이 `canAct`면 1차, 아니면 알림 순서 없음). */
  function recipientAssignments(req: Request, recipientId: string): Response {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const viewer = auth.account.me;
    if (recipientId === MOCK_PREPARING_RECIPIENT_ID) return ok(mockPreparingAssignments());
    const managed = viewer.role === "SOCIAL_WORKER" ? managedRecipients.assignmentsOf(recipientId) : null;
    if (managed) return ok(managed);
    const incident = [...incidentMap.values()].find((i) => i.recipientId === recipientId);
    if (!incident || !incident.isAssigned) return fail("RESOURCE_NOT_FOUND");
    return ok([{ userId: viewer.id, name: viewer.name, role: viewer.role, alertPriority: incident.canAct ? 1 : null, isAlertReachable: true }]);
  }

  /** `GET /recipients/{id}`와 `/activity`·`/devices`(담당자). 대시보드에 있는 대상자만 배정된 것으로 봅니다. */
  function recipientInfo(req: Request, url: URL, recipientId: string, sub: string | undefined): Response {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const { role } = auth.account.me;
    if (role !== "CARE_WORKER" && role !== "SOCIAL_WORKER") return fail("AUTH_ROLE_FORBIDDEN");
    if (recipientId === MOCK_PREPARING_RECIPIENT_ID && sub === undefined) return ok(mockPreparingDetail());
    // 사회복지사가 이 mock에서 등록한 대상자(`SW-051` → `SW-052` → `ST-040`, #957)
    const managed = role === "SOCIAL_WORKER" ? managedRecipients.staffDetail(recipientId) : null;
    if (managed) {
      if (sub === undefined) return ok(managed);
      if (sub === "/devices") return ok([]);
    }
    const item = mockDashboard(now()).find((r) => r.id === recipientId);
    if (!item) return fail("RESOURCE_NOT_FOUND");
    if (sub === "/devices") return ok(recipientManage.applyDevices(mockRecipientDevices(recipientId)));
    if (sub === undefined) return ok(mockRecipientDetail(item));
    const today = new Date(now().getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
    return ok(mockRecipientActivity(today, url.searchParams.get("date") ?? today));
  }

  /** 사회복지사의 대상자 수정 화면 값(`?view=edit`)과 수정(`PATCH`) (#485). 사회복지사만입니다. */
  function managedRecipient(req: Request, recipientId: string): Response | Promise<Response> {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    if (auth.account.me.role !== "SOCIAL_WORKER") return fail("AUTH_ROLE_FORBIDDEN");
    return req.method === "PATCH" ? managedRecipients.update(req, recipientId) : managedRecipients.editView(recipientId);
  }

  /** 배정 후보 조회와 배정 저장(`SW-052`, #957). 관리자 웹은 이 mock을 쓰지 않아 사회복지사만 엽니다. */
  function managedAssignment(req: Request, recipientId: string, kind: "staff" | "save"): Response | Promise<Response> {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const { me } = auth.account;
    if (me.role !== "SOCIAL_WORKER") return fail("AUTH_ROLE_FORBIDDEN");
    return kind === "staff" ? managedRecipients.assignableStaff(recipientId, me) : managedRecipients.replaceAssignments(req, recipientId, me);
  }

  /** `ST-040` "기기 추가": 생활지원사만. 코드는 늘 대기 상태입니다. */
  function registrationCode(req: Request, recipientId: string | null, codeId: string): Response {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    if (auth.account.me.role !== "CARE_WORKER") return fail("AUTH_ROLE_FORBIDDEN");
    if (recipientId === null) return ok(mockRegistrationStatus(codeId, now()));
    if (!mockDashboard(now()).some((r) => r.id === recipientId)) return fail("RESOURCE_NOT_FOUND");
    return ok(mockRegistrationCode(codeId, now()));
  }

  /** 실시간 열람 중인지: 사건이 진행 중이고 열람이 끝나는 시각 전(명세 03 F-LIVE-01 1·5번) */
  function liveOpen(incident: MockIncident, nowMs: number): boolean {
    return OPEN_STATUSES.has(incident.status) && incident.liveExpiresAtMs !== null && incident.liveExpiresAtMs > nowMs;
  }

  /** `POST /incidents/{id}/live-tokens`: 1·2차 담당자와 보호자. 열람 시간 밖이면 403 `LIVE_ACCESS_EXPIRED`(명세 06장 3-5). 토큰 값은 가짜입니다. */
  function liveTokens(req: Request, id: string): Response | Promise<Response> {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const incident = incidentMap.get(id);
    if (!incident) return fail("RESOURCE_NOT_FOUND");
    if (!incident.isAssigned) return fail("RESOURCE_NOT_FOUND");
    const isGuardian = auth.account.me.role === "GUARDIAN";
    if (!isGuardian && !incident.canAct) return fail("AUTH_ROLE_FORBIDDEN");
    const response = liveOpen(incident, now().getTime())
      ? ok({ expiresAt: new Date(incident.liveExpiresAtMs!).toISOString(), skeleton: { wsTicket: `mock-ticket-${incident.id}-${++liveTicketSeq}` }, video: null })
      : fail("LIVE_ACCESS_EXPIRED");
    if (heldLiveTokens) return new Promise<Response>((resolve) => heldLiveTokens!.push(() => resolve(response)));
    return response;
  }

  /** `POST /incidents/{id}/live-extensions`: 진행 중인 사건의 1·2차 담당자만, 누른 때부터 다시 10분, 사건당 3번까지(명세 03 F-LIVE-01 3번). */
  function extendLive(req: Request, id: string): Response {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const incident = incidentMap.get(id);
    if (!incident) return fail("RESOURCE_NOT_FOUND");
    if (auth.account.me.role === "GUARDIAN") return fail("AUTH_ROLE_FORBIDDEN");
    const nowMs = now().getTime();
    if (!incident.canAct || !liveOpen(incident, nowMs) || incident.liveExtendCount >= MOCK_LIVE_RULES.extendMaxCount) return fail("LIVE_EXTEND_NOT_ALLOWED");
    incident.liveExpiresAtMs = nowMs + MOCK_LIVE_RULES.extendSec * 1000;
    incident.liveExtendCount += 1;
    emitUpdate(incident, false);
    return ok({ expiresAt: new Date(incident.liveExpiresAtMs).toISOString(), extendCount: incident.liveExtendCount });
  }

  function extendContactView(req: Request, id: string): Response {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const incident = incidentMap.get(id);
    if (!incident) return fail("RESOURCE_NOT_FOUND");
    const nowMs = now().getTime();
    const until = incident.contactViewUntilMs;
    const allowed =
      !OPEN_STATUSES.has(incident.status) &&
      actedBy(incident, auth.account.me.id) &&
      until !== null &&
      until > nowMs &&
      until - nowMs <= 10 * 60_000 &&
      incident.extendCount < 2;
    if (!allowed) return fail("CONTACT_VIEW_EXTEND_NOT_ALLOWED");
    incident.contactViewUntilMs = until + 30 * 60_000;
    incident.extendCount += 1;
    emitUpdate(incident, false);
    return ok({ contactViewUntil: new Date(incident.contactViewUntilMs).toISOString(), extendCount: incident.extendCount });
  }

  /** "가는 중"이면 다시 묻기까지(mock 전용, 서버의 `incident.dispatch_check_min`) */
  const MOCK_DISPATCH_CHECK_SEC = 30 * 60;

  /**
   * `POST /incidents/{id}/close-check-replies`: 닫은 뒤 확인의 답(명세 03 F-INC-10, 서버 #135).
   * 닫은 뒤 확인 알림을 받은 담당자만(그 밖은 403 `INCIDENT_ACTION_NOT_ALLOWED`), 오탐으로 끝난 뒤 `reopenUntilMs` 안에만(지나면 409 `INCIDENT_CHECK_NOT_PENDING`) 받습니다.
   * "119 신고"는 조치를 119 신고로 바꾸고 모의 119를 한 번 접수합니다(같은 요청 ID는 처음 결과). "오탐 맞음"은 사건을 그대로 두고 답만 남기며, 그 뒤의 답은 409입니다.
   */
  async function replyCloseCheck(req: Request, id: string): Promise<Response> {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const viewer = auth.account.me;
    const incident = incidentMap.get(id);
    if (!incident) return fail("RESOURCE_NOT_FOUND");
    if (viewer.role !== "CARE_WORKER" && viewer.role !== "SOCIAL_WORKER") return fail("AUTH_ROLE_FORBIDDEN");
    const body = (await req.json().catch(() => null)) as { clientRequestId?: unknown; reply?: unknown } | null;
    const clientRequestId = typeof body?.clientRequestId === "string" && body.clientRequestId !== "" ? body.clientRequestId : null;
    if (!clientRequestId || (body?.reply !== "CALL_119" && body?.reply !== "CONFIRM_FALSE")) return fail("VALIDATION_FAILED", { fields: [{ field: "body", reason: "invalid" }] });
    const reply = body.reply;
    const earlier = closeCheckResults.get(clientRequestId);
    if (earlier) return ok({ ...earlier, status: incident.status });
    if (checkReplyFailures > 0) {
      checkReplyFailures -= 1;
      return fail("INTERNAL_ERROR");
    }
    if (!incident.isAssigned) return fail("RESOURCE_NOT_FOUND");
    if (!incident.closeCheckRequested) return fail("INCIDENT_ACTION_NOT_ALLOWED", { status: incident.status });
    const nowMs = now().getTime();
    if (incident.status !== "DISMISSED" || (incident.reopenUntilMs ?? 0) <= nowMs) return fail("INCIDENT_CHECK_NOT_PENDING");
    const repliedAt = new Date(nowMs).toISOString();
    checkReplies.push({ incidentId: id, kind: "CLOSE_CHECK", reply });
    if (reply === "CALL_119") {
      calls119.push(id);
      incident.emergencyCall = { isAccepted: true, trigger: "MANUAL" };
      incident.status = "RESOLVED";
      incident.action = { actionType: "CALL_119", by: "SELF", actedAt: repliedAt, actedById: viewer.id };
      incident.close = { closeMethod: "CALL_119", linkedIncidentId: null };
      incident.reopenUntilMs = null;
      incident.contactViewBaseUntilMs = nowMs + MOCK_ACTION_RULES.contactViewAfterCloseSec * 1000;
      incident.contactViewUntilMs = incident.contactViewBaseUntilMs;
    }
    incident.closeCheckRequested = false;
    const data = { incidentId: id, status: incident.status, reply, repliedAt };
    closeCheckResults.set(clientRequestId, data);
    emitUpdate(incident, false);
    return ok(data);
  }

  /**
   * `POST /incidents/{id}/dispatch-checks`: 출동 뒤 도착 확인의 답(명세 03 F-INC-11, 서버 #135).
   * 묻고 답을 기다리는 동안에만 받습니다(아니면 409 `INCIDENT_CHECK_NOT_PENDING`). "가는 중"이면 다시 물을 시각을 돌려주고, "못 감"이면 119 보류로 둡니다.
   */
  async function replyDispatchCheck(req: Request, id: string): Promise<Response> {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const viewer = auth.account.me;
    const incident = incidentMap.get(id);
    if (!incident) return fail("RESOURCE_NOT_FOUND");
    if (viewer.role !== "CARE_WORKER" && viewer.role !== "SOCIAL_WORKER") return fail("AUTH_ROLE_FORBIDDEN");
    const body = (await req.json().catch(() => null)) as { reply?: unknown } | null;
    const reply = body?.reply;
    if (reply !== "ARRIVED" && reply !== "ON_THE_WAY" && reply !== "CANNOT_GO") return fail("VALIDATION_FAILED", { fields: [{ field: "reply", reason: "invalid" }] });
    if (checkReplyFailures > 0) {
      checkReplyFailures -= 1;
      return fail("INTERNAL_ERROR");
    }
    if (!incident.isAssigned) return fail("RESOURCE_NOT_FOUND");
    if (!actedBy(incident, viewer.id)) return fail("INCIDENT_ACTION_NOT_ALLOWED", { status: incident.status });
    if (!incident.dispatchCheckPending) return fail("INCIDENT_CHECK_NOT_PENDING");
    const nowMs = now().getTime();
    checkReplies.push({ incidentId: id, kind: "DISPATCH_CHECK", reply });
    incident.dispatchCheckPending = false;
    const nextCheckAt = reply === "ON_THE_WAY" ? new Date(nowMs + MOCK_DISPATCH_CHECK_SEC * 1000).toISOString() : null;
    incident.timer = reply === "ON_THE_WAY" ? "DISPATCH_CHECK" : reply === "CANNOT_GO" ? "CALL_HOLD" : null;
    incident.dueAt = nextCheckAt;
    emitUpdate(incident, false);
    return ok({ incidentId: id, reply, nextCheckAt });
  }

  /** 다음 오탐 취소 요청을 이 오류로 거절합니다(시험용). */
  let reopenRejection: ErrorCode | null = null;

  /**
   * `POST /incidents/{id}/reopenings`: 오탐으로 끝낸 사건 다시 열기(명세 03 F-INC-09, 서버 #179).
   * 1·2차(mock의 `canAct`)만, 오탐 조치 뒤 `reopenUntilMs` 안에만 받습니다. 원래 사건은 `DISMISSED` 그대로 결과 분류만 기타가 되고,
   * 같은 대상자·카메라로 1차부터 시작하는 새 사건을 만들어 `close.linkedIncidentId`로 잇습니다. 진행 중인 사건이 있거나 이미 다시 열었으면 409입니다.
   */
  function reopenIncident(req: Request, id: string): Response {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const viewer = auth.account.me;
    const incident = incidentMap.get(id);
    if (!incident) return fail("RESOURCE_NOT_FOUND");
    if (viewer.role !== "CARE_WORKER" && viewer.role !== "SOCIAL_WORKER") return fail("AUTH_ROLE_FORBIDDEN");
    if (!incident.isAssigned) return fail("RESOURCE_NOT_FOUND");
    if (!incident.canAct) return fail("INCIDENT_ACTION_NOT_ALLOWED", { status: incident.status });
    if (reopenRejection) {
      const code = reopenRejection;
      reopenRejection = null;
      return fail(code);
    }
    const hasOpen = [...incidentMap.values()].some((i) => i.recipientId === incident.recipientId && OPEN_STATUSES.has(i.status));
    if (!accessOf(incident, viewer.id, now().getTime()).canReopen || hasOpen) return fail("INCIDENT_REOPEN_NOT_ALLOWED");
    const next = incidents.create({
      type: incident.type,
      recipientId: incident.recipientId,
      recipientName: incident.recipientName,
      camera: incident.camera,
      isTest: incident.isTest,
      score: incident.score,
      assignees: incident.assignees,
    });
    next.detectedAt = incident.detectedAt;
    next.reopenedFromId = incident.id;
    incident.outcome = "OTHER";
    incident.falseAlarmReason = null;
    incident.close = { closeMethod: incident.close?.closeMethod ?? "SCREEN_ONLY", linkedIncidentId: next.id };
    emitUpdate(incident, false);
    return ok({ incidentId: next.id, reopenedFromId: incident.id }, 201);
  }

  /**
   * `POST /incidents/{id}/state-confirmations`: "상태 확인됨"(명세 03 F-ESC-10, 서버 #129). 1·2차(mock의 `canAct`)만 받습니다.
   * "상태를 볼 수 없음"이면 회복 확인 대기로 바꿔 체인을 멈추고 `isConfirmed` 참, 이미 풀렸으면 그대로 두고 거짓, 끝난 사건은 409입니다.
   */
  function confirmState(req: Request, id: string): Response {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const viewer = auth.account.me;
    const incident = incidentMap.get(id);
    if (!incident) return fail("RESOURCE_NOT_FOUND");
    if (viewer.role !== "CARE_WORKER" && viewer.role !== "SOCIAL_WORKER") return fail("AUTH_ROLE_FORBIDDEN");
    if (!incident.isAssigned) return fail("RESOURCE_NOT_FOUND");
    if (!incident.canAct) return fail("INCIDENT_ACTION_NOT_ALLOWED", { status: incident.status });
    if (!OPEN_STATUSES.has(incident.status)) return fail("INCIDENT_ALREADY_CLOSED");
    if (incident.timer !== "UNOBSERVED") return ok({ incidentId: incident.id, isConfirmed: false, status: incident.status });
    incident.status = "RECOVERY_PENDING";
    incident.recovery = { by: "STAFF_CONFIRMED", at: now().toISOString() };
    incident.timer = null;
    incident.dueAt = null;
    emitUpdate(incident, false);
    return ok({ incidentId: incident.id, isConfirmed: true, status: incident.status });
  }

  /** 목록 한 줄(`GET /incidents`, 이 앱이 가정한 모양). 상세 주소와 전화번호는 어떤 경우에도 넣지 않습니다. */
  function listItem(incident: MockIncident, viewerId: string, nowMs: number): IncidentListItem {
    const { view, contactViewUntil } = accessOf(incident, viewerId, nowMs);
    const cameras = incident.cameras
      ? incident.cameras.map((c, i) => ({ deviceId: `40000000-0000-4000-8000-00000000000${i + 1}`, label: c.label, location: "LIVING_ROOM" as const, isTracking: c.isTracking }))
      : incident.camera
        ? [{ deviceId: "40000000-0000-4000-8000-000000000001", label: incident.camera, location: "LIVING_ROOM" as const, isTracking: true }]
        : [];
    return {
      id: incident.id,
      displayNo: `FALL-20261208-${incident.id.slice(-4)}`,
      type: incident.type,
      status: incident.status,
      isTest: incident.isTest,
      detectedAt: incident.detectedAt,
      recipient: { id: incident.recipientId, name: incident.recipientName },
      cameras,
      chain: { step: incident.step, timer: incident.timer, dueAt: incident.dueAt },
      action: incident.action ? { actionType: incident.action.actionType, actedAt: incident.action.actedAt } : null,
      outcome: incident.outcome,
      emergencyCall: incident.emergencyCall ? { trigger: incident.emergencyCall.trigger ?? "NO_RESPONSE", isAccepted: incident.emergencyCall.isAccepted } : null,
      closeMethod: incident.close?.closeMethod ?? null,
      myPermissions: { view, contactViewUntil },
    };
  }

  /**
   * `GET /incidents`: 사건 목록(명세 03 F-INC-05, 05장 `ST-030`)을 서버(#130)가 할 일대로 흉내 냅니다.
   * - 배정되지 않은 대상자의 사건은 내주지 않습니다.
   * - 순서: 진행 중(긴급 창과 같은 순서) → 대응 중(최근 조치한 순) → 지난 사건(최신순). 모든 줄에 정렬 키를 붙이고
   *   커서는 마지막 줄의 키입니다. 키보다 뒤에 있는 줄만 다음 쪽이므로, 쪽 사이에 사건이 생기거나 끝나도 같은 줄이 두 번 나오거나 빠지지 않습니다.
   * - 거르기: `status`(여러 개), `type`, `from`·`to`(감지 시각), `recipientId`. `limit`은 기본 20, 최대 100.
   */
  function listIncidents(req: Request, url: URL): Response | Promise<Response> {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    if (listFailures > 0) {
      listFailures -= 1;
      return fail("INTERNAL_ERROR");
    }
    const viewer = auth.account.me;
    if (viewer.role === "GUARDIAN") return fail("AUTH_ROLE_FORBIDDEN");
    const params = url.searchParams;
    const limitText = params.get("limit");
    const limit = limitText === null ? 20 : Number(limitText);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return fail("VALIDATION_FAILED", { fields: [{ field: "limit", reason: "INVALID" }] });
    }
    const statuses = new Set(params.getAll("status"));
    const type = params.get("type");
    const fromMs = params.get("from") ? Date.parse(params.get("from")!) : null;
    const toMs = params.get("to") ? Date.parse(params.get("to")!) : null;
    const recipientId = params.get("recipientId");
    const cursor = params.get("cursor");
    let after: string | null = null;
    if (cursor !== null) {
      try {
        after = atob(cursor);
      } catch {
        return fail("VALIDATION_FAILED", { fields: [{ field: "cursor", reason: "INVALID" }] });
      }
    }

    const nowMs = now().getTime();
    const visible = [...incidentMap.values()].filter((incident) => {
      if (!incident.isAssigned) return false;
      if (statuses.size > 0 && !statuses.has(incident.status)) return false;
      if (type && incident.type !== type) return false;
      const detectedMs = Date.parse(incident.detectedAt);
      if (fromMs !== null && detectedMs < fromMs) return false;
      if (toMs !== null && detectedMs >= toMs) return false;
      if (recipientId && incident.recipientId !== recipientId) return false;
      return true;
    });
    const items = new Map(visible.map((incident) => [incident.id, listItem(incident, viewer.id, nowMs)] as const));
    // 진행 중 사건의 순서는 긴급 창(`ST-010`)과 같습니다.
    const activeOrder = sortCards(
      visible.filter((i) => OPEN_STATUSES.has(i.status)).map((i) => ({ incidentId: i.id, detail: items.get(i.id)! })),
    ).map((card) => card.incidentId);
    const keyOf = (incident: MockIncident): string => {
      const { open, respondingAfterClose } = accessOf(incident, viewer.id, nowMs);
      if (open) return `0:${padKey(activeOrder.indexOf(incident.id))}:${incident.id}`;
      if (respondingAfterClose) return `1:${padKey(MAX_KEY_MS - Date.parse(incident.action?.actedAt ?? incident.detectedAt))}:${incident.id}`;
      return `2:${padKey(MAX_KEY_MS - Date.parse(incident.detectedAt))}:${incident.id}`;
    };
    const ordered = visible.map((incident) => ({ incident, key: keyOf(incident) })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const rest = after === null ? ordered : ordered.filter((entry) => entry.key > after);
    const page = rest.slice(0, limit);
    const nextCursor = rest.length > limit ? btoa(page[page.length - 1]!.key) : null;
    const response = json(200, { data: page.map((entry) => items.get(entry.incident.id)!), meta: { nextCursor, traceId: traceId() } });
    if (listHeld) return new Promise<Response>((resolve) => listHeld!.push(() => resolve(response)));
    return response;
  }

  /** `POST /notifications/{id}/events`: 로그인 토큰으로 오는 열람·도착 보고(명세 06장 3-3). */
  async function notificationEvent(req: Request, notificationId: string): Promise<Response> {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    if (notificationEventFailures > 0) {
      notificationEventFailures -= 1;
      return fail("INTERNAL_ERROR");
    }
    const body = (await req.json().catch(() => null)) as { status?: string } | null;
    if (body?.status !== "READ" && body?.status !== "DELIVERED") {
      return fail("VALIDATION_FAILED", { fields: [{ field: "status", reason: "INVALID" }] });
    }
    notificationEvents.push({ notificationId, status: body.status });
    if (body.status === "READ") inboxRead.add(notificationId);
    const incident = incidentMap.get(notificationIncident.get(notificationId) ?? "");
    return ok({
      notificationId,
      status: body.status,
      incident: { id: incident?.id ?? "", isActive: incident ? OPEN_STATUSES.has(incident.status) : true },
    });
  }

  /**
   * `GET /notifications/{id}`: 알림 1건의 문구(명세 03 F-ESC-01, 서버 고정 템플릿). 받는 사람 본인만 부를 수 있어
   * 모르는 알림은 404입니다. 문구는 서버 템플릿 `STEP_FALL`(담당자)·`GUARDIAN_FALL`(보호자)과 같은 모양입니다.
   */
  function notificationContent(req: Request, notificationId: string): Response {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    notificationContentRequests.push(notificationId);
    if (notificationContentFailures > 0) {
      notificationContentFailures -= 1;
      return fail("INTERNAL_ERROR");
    }
    const incident = incidentMap.get(notificationIncident.get(notificationId) ?? "");
    if (!incident) return fail("RESOURCE_NOT_FOUND");
    const isGuardian = auth.account.me.role === "GUARDIAN";
    const clock = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(incident.detectedAt));
    const title = `[${isGuardian ? "확인 필요" : "낙상 의심"}] ${incident.recipientName} 님`;
    const body = isGuardian
      ? `${clock}에 낙상이 의심됩니다. 담당자에게 알렸습니다. 응급 시 직접 119에 신고하세요.`
      : `${incident.camera ?? "카메라"} · ${clock} 감지. 지금 확인해 주세요.`;
    return ok({
      notificationId,
      type: isGuardian ? "INCIDENT_GUARDIAN" : "INCIDENT_STEP",
      channel: "EMERGENCY",
      step: isGuardian ? null : incident.step,
      incidentId: incident.id,
      reportId: null,
      visitLogId: null,
      recipientId: incident.recipientId,
      title,
      body,
      createdAt: incident.detectedAt,
    });
  }

  /** 이 계정의 알림함. 읽음 보고한 것은 읽음으로 칩니다. */
  function inboxOf(role: Role) {
    return mockInbox(role).map((item) => (inboxRead.has(item.id) ? { ...item, isRead: true } : item));
  }

  /** `GET /notifications`(내 알림함): 최신순, `channel`로 거르기, 커서(자리 번호). 알림 문구는 서버 템플릿 문구입니다. */
  function listInbox(req: Request, url: URL): Response {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const role = auth.account.me.role;
    if (role !== "CARE_WORKER" && role !== "SOCIAL_WORKER" && role !== "GUARDIAN") return fail("AUTH_ROLE_FORBIDDEN");
    const channel = url.searchParams.get("channel");
    if (channel !== null && channel !== "EMERGENCY" && channel !== "GENERAL") return fail("VALIDATION_FAILED", { fields: [{ field: "channel", reason: "INVALID" }] });
    const limit = Number(url.searchParams.get("limit") ?? 20);
    const cursor = url.searchParams.get("cursor");
    const start = cursor === null ? 0 : Number(atob(cursor));
    const all = inboxOf(role).filter((item) => channel === null || item.channel === channel);
    const page = all.slice(start, start + limit);
    const nextCursor = start + limit < all.length ? btoa(String(start + limit)) : null;
    return json(200, { data: page, meta: { nextCursor, traceId: traceId() } });
  }

  /** 보호자 홈 목록. 공유 알림이 켜진 진행 중 사건이 있으면 그 어르신이 "확인 필요"가 됩니다(없는 필드는 서버처럼 싣지 않음). */
  function guardianRecipients(): GuardianRecipientListItem[] {
    const open = [...incidentMap.values()].find((i) => i.isAssigned && i.guardian.isAlertEnabled && OPEN_STATUSES.has(i.status));
    const base = mockGuardianRecipients().map((item): GuardianRecipientListItem =>
      open ? { ...item, condition: "CHECK_NEEDED", activeIncident: { id: open.id, type: open.type, detectedAt: open.detectedAt } } : item,
    );
    // `GD-040`에서 더 연결한 어르신(#1002)
    return [...base, ...signupApi.linkedRecipients()];
  }

  /** 계정 ID → 부재 기간. 응답의 `isActive`는 지금 시각으로 다시 셉니다. */
  const absences = new Map<string, { startsAt: string; endsAt: string }>();
  const absence = {
    auth(req: Request) {
      const auth = authenticate(req);
      if (auth instanceof Response) return auth;
      return auth.account.me.role === "CARE_WORKER" || auth.account.me.role === "SOCIAL_WORKER" ? auth : fail("AUTH_ROLE_FORBIDDEN");
    },
    view(row: { startsAt: string; endsAt: string } | undefined) {
      const at = now().getTime();
      if (!row || Date.parse(row.endsAt) <= at) return null;
      return { ...row, isActive: Date.parse(row.startsAt) <= at };
    },
    get(req: Request) {
      const auth = absence.auth(req);
      return auth instanceof Response ? auth : ok(absence.view(absences.get(auth.account.me.id)));
    },
    async set(req: Request) {
      const auth = absence.auth(req);
      if (auth instanceof Response) return auth;
      const parsed = UserAbsenceRequest.safeParse(await req.json().catch(() => null));
      if (!parsed.success) return fail("VALIDATION_FAILED");
      if (Date.parse(parsed.data.endsAt) <= now().getTime()) return fail("VALIDATION_FAILED", { fields: [{ field: "endsAt", reason: "past" }] });
      absences.set(auth.account.me.id, parsed.data);
      return ok(absence.view(parsed.data));
    },
    clear(req: Request) {
      const auth = absence.auth(req);
      if (auth instanceof Response) return auth;
      absences.delete(auth.account.me.id);
      return ok(null);
    },
  };

  const handlers: Record<string, (req: Request, url: URL) => Response | Promise<Response>> = {
    "POST /auth/sessions": (req) => login(req),
    "POST /auth/tokens": (req) => refresh(req),
    "DELETE /auth/sessions/current": (req) => logout(req),
    "GET /users/me": (req) => {
      const auth = authenticate(req);
      return auth instanceof Response ? auth : ok({ ...auth.account.me, mustChangePassword: auth.account.mustChangePassword ?? false } satisfies Me);
    },
    // 비밀번호 변경(`CM-011`, #163). mock은 비밀번호를 저장하지 않아, 임시 비밀번호 계정만 `MOCK_TEMP_PASSWORD`로 지금 비밀번호를 확인하고 같은 값을 거부합니다.
    "PATCH /users/me": async (req) => {
      const auth = authenticate(req);
      if (auth instanceof Response) return auth;
      const body = (await req.json().catch(() => null)) as { currentPassword?: unknown; newPassword?: unknown } | null;
      if (typeof body?.currentPassword !== "string" || typeof body.newPassword !== "string") return fail("VALIDATION_FAILED");
      if (auth.account.mustChangePassword && body.currentPassword !== MOCK_TEMP_PASSWORD) return fail("AUTH_INVALID_CREDENTIALS");
      if (body.newPassword === body.currentPassword) return fail("VALIDATION_FAILED", { fields: [{ field: "newPassword", reason: "same_as_current" }] });
      auth.account.mustChangePassword = false;
      persist();
      return ok({ mustChangePassword: false });
    },
    "GET /users/me/summary": (req) => {
      const auth = authenticate(req);
      if (auth instanceof Response) return auth;
      const unread = inboxOf(auth.account.me.role).filter((item) => !item.isRead).length;
      return ok({ ...MOCK_HOME_SUMMARY, unreadNotifications: unread });
    },
    // 부재 설정(`CM-060`, F-RCP-06, #194). 생활지원사·사회복지사만. 계정마다 1건이고 끝이 지난 부재는 없는 것으로 봅니다.
    "GET /users/me/absence": (req) => absence.get(req),
    "PUT /users/me/absence": (req) => absence.set(req),
    "DELETE /users/me/absence": (req) => absence.clear(req),
    "GET /notifications": (req, url) => listInbox(req, url),
    "GET /incidents": (req, url) => listIncidents(req, url),
    "GET /statistics": (req, url) => {
      const auth = authenticate(req);
      if (auth instanceof Response) return auth;
      if (auth.account.me.role !== "SOCIAL_WORKER") return fail("AUTH_ROLE_FORBIDDEN");
      return ok(mockStatistics(url.searchParams.get("from") ?? "", url.searchParams.get("to") ?? ""));
    },
    "GET /reports": (req, url) => reports.list(req, url),
    "POST /recipients": (req) => {
      const auth = authenticate(req);
      if (auth instanceof Response) return auth;
      return auth.account.me.role === "SOCIAL_WORKER" ? managedRecipients.create(req, auth.account.me) : fail("AUTH_ROLE_FORBIDDEN");
    },
    "GET /recipients": (req, url) => {
      const auth = authenticate(req);
      if (auth instanceof Response) return auth;
      if (auth.account.me.role === "GUARDIAN") {
        if (url.searchParams.get("view") !== null) return fail("AUTH_ROLE_FORBIDDEN");
        return ok(guardianRecipients());
      }
      // 기본 목록은 사회복지사의 대상자 관리(`SW-050`, #485)만 씁니다.
      if (url.searchParams.get("view") === null && auth.account.me.role === "SOCIAL_WORKER") return managedRecipients.list();
      if (url.searchParams.get("view") !== "dashboard") return fail("AUTH_ROLE_FORBIDDEN");
      // 준비 중 대상자(운영 준비 중 구역): 생활지원사에게만 한 명. 못 채운 조건이 항목에 실립니다(8-4, #956).
      if (url.searchParams.get("status") === "PREPARING") {
        const items = auth.account.me.role === "CARE_WORKER" && preparingRecipientsOn ? mockPreparingItems() : [];
        return json(200, { data: items, meta: { nextCursor: null, summary: { activeIncidents: 0, lyingChecks: 0, pendingReports: 0, offlineDevices: 0 }, traceId: traceId() } });
      }
      const view = dashboardView();
      return json(200, { data: view.items, meta: { nextCursor: null, summary: view.summary, traceId: traceId() } });
    },
  };

  const documentApi = createMockDocuments({
    ok,
    fail,
    now,
    requireCareWorker(req) {
      const auth = authenticate(req);
      if (auth instanceof Response) return auth;
      return auth.account.me.role === "CARE_WORKER" ? { viewerId: auth.account.me.id } : fail("AUTH_ROLE_FORBIDDEN");
    },
    assignedRecipientIds: () => mockDashboard(now()).map((r) => r.id),
    visitLogs: () => visitLogApi.state,
  });

  const visitLogApi = createMockVisitLogs({
    ok,
    okList: (data, nextCursor) => json(200, { data, meta: { nextCursor, traceId: traceId() } }),
    recipientNameOf: (recipientId) => mockDashboard(now()).find((r) => r.id === recipientId)?.name ?? "대상자",
    fail,
    now,
    viewer(req) {
      const auth = authenticate(req);
      return auth instanceof Response ? auth : { viewerId: auth.account.me.id, role: auth.account.me.role };
    },
    assignedRecipientIds: () => mockDashboard(now()).map((r) => r.id),
    userIdOf: (loginId) => accounts.find((a) => a.loginId === loginId)!.me.id,
  });

  const signupApi = createSignupMock({
    accounts,
    ok,
    okList: (data) => json(200, { data, meta: { nextCursor: null, traceId: traceId() } }),
    fail,
    authenticateIndex,
  });

  /** `POST /chat/questions`(#167 전의 가짜 응답). 어떤 질문이든 같은 답과 출처 하나를 돌려줍니다. */
  function chatAnswer(req: Request): Response {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    return ok({
      answerType: "ANSWERED",
      sentences: [{ text: "지난 일일 리포트에는 식사와 복약을 확인한 기록이 있습니다.", sourceNos: [1] }],
      sources: [
        { no: 1, reportId: "60000000-0000-4000-8000-000000000001", reportType: "DAILY", reportDate: "2026-12-07", section: 4, sectionName: "안부확인 기록" },
      ],
      statisticsLink: false,
    } satisfies ChatAnswer);
  }

  const mockFetch: typeof fetch = async (input, init) => {
    // 파일을 담은 `FormData`는 Request에 싣지 않고 따로 넘깁니다(시험 환경에서 Request가 `FormData`를 다르게 읽기 때문).
    const form = init?.body instanceof FormData ? init.body : null;
    const req = new Request(input instanceof Request ? input : new URL(String(input), "http://mock.local"), form ? { ...init, body: undefined } : init);
    const url = new URL(req.url);
    const path = url.pathname.replace(/^.*\/api\/v1/, "");
    requests.push({ method: req.method, path: `${path}${url.search}` });
    const documentResponse = documentApi.handle(req, path, form);
    if (documentResponse) return documentResponse;
    const visitLogResponse = visitLogApi.handle(req, path);
    if (visitLogResponse) return visitLogResponse;
    const signupResponse = signupApi.handle(req, path);
    if (signupResponse) return signupResponse;
    const incident = /^\/incidents\/([^/]+)$/.exec(path);
    if (req.method === "GET" && incident) return incidentDetail(req, decodeURIComponent(incident[1]!));
    const timelinePath = /^\/incidents\/([^/]+)\/timeline$/.exec(path);
    if (req.method === "GET" && timelinePath) return incidentTimeline(req, decodeURIComponent(timelinePath[1]!));
    const timelineNotePath = /^\/incidents\/([^/]+)\/timeline-notes$/.exec(path);
    if (req.method === "POST" && timelineNotePath) return addTimelineNote(req, decodeURIComponent(timelineNotePath[1]!));
    const clipPath = /^\/incidents\/([^/]+)\/clips$/.exec(path);
    if (req.method === "GET" && clipPath) return incidentClips(req, decodeURIComponent(clipPath[1]!));
    const recording = /^\/incidents\/([^/]+)\/actions$/.exec(path);
    if (req.method === "POST" && recording) return recordAction(req, decodeURIComponent(recording[1]!));
    const liveTokenPath = /^\/incidents\/([^/]+)\/live-tokens$/.exec(path);
    if (req.method === "POST" && liveTokenPath) return liveTokens(req, decodeURIComponent(liveTokenPath[1]!));
    const liveExtensionPath = /^\/incidents\/([^/]+)\/live-extensions$/.exec(path);
    if (req.method === "POST" && liveExtensionPath) return extendLive(req, decodeURIComponent(liveExtensionPath[1]!));
    const extension = /^\/incidents\/([^/]+)\/contact-view-extensions$/.exec(path);
    if (req.method === "POST" && extension) return extendContactView(req, decodeURIComponent(extension[1]!));
    const reopening = /^\/incidents\/([^/]+)\/reopenings$/.exec(path);
    if (req.method === "POST" && reopening) return reopenIncident(req, decodeURIComponent(reopening[1]!));
    const stateConfirmation = /^\/incidents\/([^/]+)\/state-confirmations$/.exec(path);
    if (req.method === "POST" && stateConfirmation) return confirmState(req, decodeURIComponent(stateConfirmation[1]!));
    const closeCheck = /^\/incidents\/([^/]+)\/close-check-replies$/.exec(path);
    if (req.method === "POST" && closeCheck) return replyCloseCheck(req, decodeURIComponent(closeCheck[1]!));
    const dispatchCheck = /^\/incidents\/([^/]+)\/dispatch-checks$/.exec(path);
    if (req.method === "POST" && dispatchCheck) return replyDispatchCheck(req, decodeURIComponent(dispatchCheck[1]!));
    const reportDetail = /^\/reports\/([^/]+)$/.exec(path);
    if (req.method === "GET" && reportDetail) return reports.detail(req, decodeURIComponent(reportDetail[1]!));
    const reportRejection = /^\/reports\/([^/]+)\/rejection$/.exec(path);
    if (req.method === "POST" && reportRejection) return reports.reject(req, decodeURIComponent(reportRejection[1]!));
    const reportRegeneration = /^\/reports\/([^/]+)\/regeneration$/.exec(path);
    if (req.method === "POST" && reportRegeneration) return reports.regenerate(req, decodeURIComponent(reportRegeneration[1]!));
    const reportApproval = /^\/reports\/([^/]+)\/approval$/.exec(path);
    if (req.method === "POST" && reportApproval) return reports.approve(req, decodeURIComponent(reportApproval[1]!));
    if (req.method === "PATCH" && reportDetail) return reports.edit(req, decodeURIComponent(reportDetail[1]!));
    const reportDeliveries = /^\/reports\/([^/]+)\/deliveries$/.exec(path);
    if (req.method === "GET" && reportDeliveries) return reports.listDeliveries(req, decodeURIComponent(reportDeliveries[1]!));
    if (req.method === "POST" && reportDeliveries) return reports.resend(req, decodeURIComponent(reportDeliveries[1]!));
    const reportSub = /^\/reports\/([^/]+)\/(revisions|previews)$/.exec(path);
    if (req.method === "GET" && reportSub?.[2] === "revisions") return reports.listRevisions(req, decodeURIComponent(reportSub[1]!));
    if (req.method === "GET" && reportSub) return reports.preview(req, decodeURIComponent(reportSub[1]!), url);
    if (req.method === "POST" && path === "/report-approvals") return reports.approveBulk(req);
    const outcomePath = /^\/incidents\/([^/]+)\/outcome$/.exec(path);
    if (req.method === "PUT" && outcomePath) return saveOutcome(req, decodeURIComponent(outcomePath[1]!));
    const recipientPath = /^\/recipients\/([^/]+)(\/activity|\/devices)?$/.exec(path);
    if ((req.method === "PATCH" || url.searchParams.get("view") === "edit") && recipientPath && recipientPath[2] === undefined) {
      return managedRecipient(req, decodeURIComponent(recipientPath[1]!));
    }
    if (req.method === "GET" && recipientPath) return recipientInfo(req, url, decodeURIComponent(recipientPath[1]!), recipientPath[2]);
    const issuePath = /^\/recipients\/([^/]+)\/device-registration-codes$/.exec(path);
    if (req.method === "POST" && issuePath) return registrationCode(req, decodeURIComponent(issuePath[1]!), "50000000-0000-4000-8000-000000000001");
    const codePath = /^\/device-registration-codes\/([^/]+)$/.exec(path);
    if (req.method === "GET" && codePath) return registrationCode(req, null, decodeURIComponent(codePath[1]!));
    const managed = await recipientManage.route(req, path, mockRecipientDevices);
    if (managed) return managed;
    const assignmentPath = /^\/recipients\/([^/]+)\/assignments$/.exec(path);
    if (req.method === "GET" && assignmentPath) return recipientAssignments(req, decodeURIComponent(assignmentPath[1]!));
    if (req.method === "PUT" && assignmentPath) return managedAssignment(req, decodeURIComponent(assignmentPath[1]!), "save");
    const staffPath = /^\/recipients\/([^/]+)\/assignable-staff$/.exec(path);
    if (req.method === "GET" && staffPath) return managedAssignment(req, decodeURIComponent(staffPath[1]!), "staff");
    const content = /^\/notifications\/([^/]+)$/.exec(path);
    if (req.method === "GET" && content) return notificationContent(req, decodeURIComponent(content[1]!));
    const event = /^\/notifications\/([^/]+)\/events$/.exec(path);
    if (req.method === "POST" && event) return notificationEvent(req, decodeURIComponent(event[1]!));
    if (req.method === "POST" && path === "/chat/questions") return chatAnswer(req);
    const handler = handlers[`${req.method} ${path}`];
    return handler ? handler(req, url) : fail("RESOURCE_NOT_FOUND");
  };

  return {
    fetch: mockFetch,
    requests,
    setPreparingRecipients: (on: boolean) => {
      preparingRecipientsOn = on;
    },
    incidents,
    reports,
    decideSignup: (loginId, decision) => signupApi.decide(loginId, decision),
    realtime: {
      subscribe(listener) {
        realtimeListeners.add(listener);
        // 처음 구독하면 연결하고 인증합니다. 구독하는 쪽이 인증됨 알림도 등록한 뒤에 받도록 한 박자 늦춥니다.
        if (realtimeListeners.size === 1) queueMicrotask(() => realtimeListeners.size > 0 && realtimeConnected && emitAuthenticated());
        return () => realtimeListeners.delete(listener);
      },
      onAuthenticated(listener) {
        authListeners.add(listener);
        return () => authListeners.delete(listener);
      },
      onLiveClosed(listener) {
        liveClosedListeners.add(listener);
        return () => liveClosedListeners.delete(listener);
      },
      onFrame(listener) {
        frameListeners.add(listener);
        return () => frameListeners.delete(listener);
      },
      isLiveSubscribed: (incidentId) => liveSubs.has(incidentId),
      subscribeLive(incidentId, wsTicket) {
        liveSubs.set(incidentId, wsTicket);
        return () => {
          if (liveSubs.get(incidentId) === wsTicket) liveSubs.delete(incidentId);
        };
      },
    },
    emitFrame(frame) {
      if (!realtimeConnected || !liveSubs.has(frame.incidentId)) return;
      for (const listener of [...frameListeners]) listener(frame);
    },
    liveSubscriptions: () => new Map(liveSubs),
    emitLiveClosed(incidentId, reason) {
      if (!realtimeConnected) return;
      for (const listener of [...liveClosedListeners]) listener({ incidentId, reason });
    },
    holdLiveTokens() {
      heldLiveTokens ??= [];
    },
    releaseLiveTokens() {
      const waiting = heldLiveTokens ?? [];
      heldLiveTokens = null;
      for (const release of waiting) release();
    },
    documents: documentApi.state,
    visitLogs: visitLogApi.state,
    realtimeSubscribers: () => realtimeListeners.size,
    dropRealtime() {
      realtimeConnected = false;
      liveSubs.clear(); // 끊기면 1회용 티켓도 쓸모없습니다.
    },
    restoreRealtime() {
      realtimeConnected = true;
      emitAuthenticated();
    },
    emitAuthenticated,
    push: {
      subscribe(listener) {
        pushListeners.add(listener);
        return () => pushListeners.delete(listener);
      },
    },
    emitPush(data) {
      emitPushData(data);
    },
    actions,
    actionAttempts,
    calls119,
    checkReplies,
    failNextCheckReplies(count) {
      checkReplyFailures = count;
    },
    failNextActions(count, options = {}) {
      actionFailures = { count, recorded: options.recorded === true };
    },
    holdActions() {
      heldActions = [];
    },
    releaseActions() {
      const waiting = heldActions ?? [];
      heldActions = null;
      for (const release of waiting) release();
    },
    failNextLists(count) {
      listFailures = count;
    },
    holdLists() {
      listHeld = [];
    },
    releaseLists() {
      const waiting = listHeld ?? [];
      listHeld = null;
      for (const release of waiting) release();
    },
    notificationEvents,
    notificationContentRequests,
    failNextNotificationContent: (count) => {
      notificationContentFailures = count;
    },
    failNextNotificationEvents(count) {
      notificationEventFailures = count;
    },
    expireAccessTokens() {
      for (const record of accessTokens.values()) record.expiresAt = 0;
    },
    revokeRefreshTokens() {
      refreshTokens.clear();
      persist();
    },
  };
}
