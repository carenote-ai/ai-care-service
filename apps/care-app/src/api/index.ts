import type { PasswordChangeRequest, PasswordChangeResponse, DuplicateResolution, IncidentReportSupplement, StatisticsQueryInput, TimelineEntry, TimelineNoteCreateRequest, TimelineNoteCreateResponse } from "@ai-care/contracts";
import type {
  AgencyOption,
  ContactViewExtensionResponse,
  LiveExtensionResponse,
  LiveTokenResponse,
  NotificationContentResponse,
  OfflineViewLogRequest,
  OfflineViewLogResponse,
  DashboardItem,
  CameraLocation,
  DeviceListItem,
  DeviceRegistrationCodeCreateRequest,
  DeviceRevocationResponse,
  GuardianInviteCreateResponse,
  GuardianInviteListItem,
  RecipientDeviceListItem,
  RecipientDeviceRevocationResponse,
  RecipientGuardian,
  RecipientRegistrationCodeCreateResponse,
  DeviceRegistrationCodeCreateResponse,
  DeviceRegistrationCodeStatusResponse,
  DocumentDetailResponse,
  DocumentUploadResponse,
  GuardianRecipientListItem,
  GuardianSignupRequest,
  GuardianSignupResponse,
  GuardianLinkRequest,
  GuardianLinkResponse,
  HomeSummary,
  UserAbsence,
  UserAbsenceRequest,
  IncidentOutcomeRequest,
  IncidentReopeningResponse,
  StateConfirmationResponse,
  CloseCheckReplyRequest,
  CloseCheckReplyResponse,
  DispatchCheckRequest,
  DispatchCheckResponse,
  PushTokenRegisterRequest,
  PushTokenRegisterResponse,
  PushTokenUpdateRequest,
  ReapplicationRequest,
  RecipientActivity,
  RecipientAssignment,
  RecipientAssignmentsReplaceRequest,
  AssignableStaffItem,
  RecipientOfflineCacheItem,
  RecipientCreateRequest,
  RecipientDetail,
  RecipientListItem,
  RecipientStaffDetail,
  RecipientUpdateRequest,
  GuardianIncidentDetail,
  GuardianReportDetail,
  ReportEditRequest,
  ReportPreviewAudience,
  ReportListQueryInput,
  SignupResponse,
  StaffSignupRequest,
  VisitLogCancellationResponse,
  VisitLogConfirmationResponse,
  VisitLogCreateRequest,
  VisitLogDetail,
  VisitLogListQueryInput,
  VisitLogSaveResponse,
  VisitLogSchemaResponse,
  VisitLogUpdateRequest,
} from "@ai-care/contracts";
import { createHttp, type Http, type HttpConfig, type SessionPort } from "./client.js";
import * as auth from "./auth.js";
import * as chat from "./chat.js";
import type { ChatAnswer, ChatQuestionRequest } from "./chat.js";
import * as documents from "./documents.js";
import * as incidents from "./incidents.js";
import * as offlineViewLogs from "./offlineViewLogs.js";
import * as pushTokens from "./pushTokens.js";
import * as recipientManage from "./recipientManage.js";
import * as recipients from "./recipients.js";
import * as reports from "./reports.js";
import * as signup from "./signup.js";
import * as statistics from "./statistics.js";
import type { StatisticsResponse } from "./statistics.js";
import * as users from "./users.js";
import * as notifications from "./notifications.js";
import * as visitLogs from "./visitLogs.js";
import type { ReportDeliveriesResponse, ReportResendResponse, ReportApprovalResponse, ReportBulkApprovalResponse, ReportDetail, ReportListPage, ReportPreviewResponse, ReportRevisionsResponse } from "./reports.js";
import type { VisitLogListPage } from "./visitLogs.js";
import type {
  ActionRequest,
  ActionResponse,
  IncidentClipsResponse,
  IncidentDetail,
  IncidentListItem,
  IncidentListPage,
  IncidentListQuery,
  IncidentSummary,
  LoginRequest,
  LoginResponse,
  Me,
  NotificationEventRequest,
  NotificationEventResponse,
  RefreshResponse,
  EmergencyBandResponse,
} from "./types.js";

export type { ChatAnswer, ChatQuestionRequest } from "./chat.js";
export { ApiError, isForbidden, isInaccessible, NetworkError } from "./client.js";
export type { HttpConfig, SessionPort } from "./client.js";
export { ACTION_MEMO_MAX_LENGTH } from "./types.js";
export type {
  ReportDeliveriesResponse,
  ReportDeliveryItem,
  ReportResendResponse,
  ReportApprovalResponse,
  ReportBulkApprovalResponse,
  ReportDetail,
  ReportListItem,
  ReportListPage,
  ReportPreviewResponse,
  ReportRevisionsResponse,
} from "./reports.js";
export type { VisitLogListPage } from "./visitLogs.js";
export type { NotificationInboxItem, NotificationInboxPage, NotificationInboxQueryInput } from "./notifications.js";
export type { StatisticsResponse } from "./statistics.js";
export type {
  ActionRequest,
  ActionResponse,
  ChosenCloseMethod,
  IncidentClipsResponse,
  IncidentDetail,
  IncidentListItem,
  IncidentListPage,
  IncidentListQuery,
  IncidentSummary,
  IncidentView,
  LoginRequest,
  LoginResponse,
  Me,
  NotificationEventRequest,
  NotificationEventResponse,
  RecordableActionType,
  RefreshResponse,
  TokenDelivery,
  EmergencyBandResponse,
} from "./types.js";

/** 앱이 부르는 API 전부. 화면은 이 객체의 함수만 부르고, 주소·헤더·갱신은 모릅니다. */
export interface CareApi {
  /** 토큰 없이 부르는 인증 호출 (로그인·갱신) */
  auth: {
    login(body: LoginRequest): Promise<LoginResponse>;
    refreshTokens(refreshToken: string | null): Promise<RefreshResponse>;
    /** 담당자 가입 신청(`CM-020`, `POST /users`). 성공하면 계정은 `PENDING`입니다. */
    signup(body: StaffSignupRequest): Promise<SignupResponse>;
    /** 보호자 가입(`CM-021`, `POST /users` + 초대 코드). 성공하면 계정은 바로 `ACTIVE`이고 대상자와 연결됩니다. */
    signupGuardian(body: GuardianSignupRequest): Promise<GuardianSignupResponse>;
    /** 가입 화면의 소속 기관 목록(`GET /agencies`, 인증 없이 ID와 이름만) */
    listAgencyOptions(): Promise<AgencyOption[]>;
  };
  /** 토큰을 싣고 만료 때 한 번 갱신해 다시 보내는 호출 */
  logout(pushTokenId?: string): Promise<null>;
  getMe(): Promise<Me>;
  /** 반려된 가입을 고친 값으로 다시 신청(`CM-030`, `POST /users/me/reapplication`) */
  reapplySignup(body: ReapplicationRequest): Promise<SignupResponse>;
  /** 내 비밀번호 변경(`CM-011`, `PATCH /users/me`). 지금 비밀번호를 확인합니다. */
  changeMyPassword(body: PasswordChangeRequest): Promise<PasswordChangeResponse>;
  getHomeSummary(): Promise<HomeSummary>;
  /** 내 부재 기간(`CM-060` 부재 설정, F-RCP-06). 없으면 `null` */
  getMyAbsence(): Promise<UserAbsence | null>;
  setMyAbsence(body: UserAbsenceRequest): Promise<UserAbsence>;
  clearMyAbsence(): Promise<null>;
  listDashboardRecipients(): Promise<DashboardItem[]>;
  /** 담당하는 준비 중 대상자와 못 채운 조건(`CW-010` "운영 준비 중" 구역) */
  listPreparingRecipients(): Promise<DashboardItem[]>;
  /** 서버 없이 보는 목록용 저장 응답(1·2차 배정 대상자의 번호·이름·전화번호, F-OPS-07) */
  listOfflineCache(): Promise<RecipientOfflineCacheItem[]>;
  /** 담당 대상자 전부(커서를 끝까지). 대상자로 거르는 칸처럼 배정된 모두가 필요한 곳에 씁니다. */
  listAllDashboardRecipients(): Promise<DashboardItem[]>;
  /** 사회복지사 대시보드(`SW-010`): 배정된 대상자 전부와 상단 요약 */
  getDashboard(): Promise<recipients.DashboardView>;
  /** 보호자에게 연결된 어르신 목록(`GD-010`) */
  listGuardianRecipients(): Promise<GuardianRecipientListItem[]>;
  /** `GD-040` 어르신 추가: 로그인한 보호자가 초대 코드로 어르신을 더 연결(`POST /guardians`, #1002) */
  linkGuardian(body: GuardianLinkRequest): Promise<GuardianLinkResponse>;
  /** 사건 목록 한 쪽(`ST-030`, 커서 방식) */
  listIncidents(query?: IncidentListQuery): Promise<IncidentListPage>;
  /** 조건에 맞는 사건 전부(커서를 따라 끝까지). 긴급 창이 진행 중 사건을 서버 목록과 맞출 때 씁니다(#240). */
  listAllIncidents(query?: Omit<IncidentListQuery, "cursor" | "limit">): Promise<IncidentListItem[]>;
  /** 사건 상세(긴급 창 카드에 쓰는 필드만) */
  getIncident(incidentId: string): Promise<IncidentSummary>;
  getGuardianIncident(incidentId: string): Promise<GuardianIncidentDetail>;
  /** 사건 상세 전체(`ST-020`·`ST-031`) */
  getIncidentDetail(incidentId: string): Promise<IncidentDetail>;
  /** 직전 10초 좌표(`ST-020`·`ST-031` 재생) */
  getIncidentClips(incidentId: string): Promise<IncidentClipsResponse>;
  /** 알림 1건의 문구(제목·본문). 긴급 창이 서버 템플릿 문구를 그대로 보일 때 씁니다. */
  getNotificationContent(notificationId: string): Promise<NotificationContentResponse>;
  /** 알림 열람 보고(`READ`). 로그인 토큰으로 부릅니다. */
  reportNotificationEvent(notificationId: string, body: NotificationEventRequest): Promise<NotificationEventResponse>;
  /** 로그인 전 긴급 띠(`GET /incidents/{id}/emergency-band`). 로그인 토큰 없이 그 알림의 `ackToken`으로 부릅니다(#127). */
  getEmergencyBand(incidentId: string, ackToken: string): Promise<EmergencyBandResponse>;
  /** 조치 뒤 열람 시간 연장(조치한 본인만) */
  extendContactView(incidentId: string): Promise<ContactViewExtensionResponse>;
  /** 실시간 열람 토큰(1·2차 담당자·보호자). 남은 열람 시간은 응답의 `expiresAt`으로 잽니다. */
  issueLiveTokens(incidentId: string): Promise<LiveTokenResponse>;
  /** 실시간 열람 10분 연장(1·2차 담당자) */
  extendLive(incidentId: string): Promise<LiveExtensionResponse>;
  /** 조치 기록(`ST-021`에서 확인한 뒤). 같은 `clientRequestId`로 다시 부르면 처음 결과가 돌아옵니다. */
  recordAction(incidentId: string, body: ActionRequest): Promise<ActionResponse>;
  /** 사건 타임라인(`ST-020`·`ST-031`·`ST-071`, F-INC-06) */
  getIncidentTimeline(incidentId: string): Promise<TimelineEntry[]>;
  /** 타임라인 메모 추가(출처 `[입력]`, 배정된 담당자) */
  addTimelineNote(incidentId: string, body: TimelineNoteCreateRequest): Promise<TimelineNoteCreateResponse>;
  /** 결과 분류 저장(`ST-031`·`ST-020` 대응 중). 응답은 저장한 뒤의 사건 상세입니다. */
  saveIncidentOutcome(incidentId: string, body: IncidentOutcomeRequest): Promise<IncidentDetail>;
  /** 오탐으로 끝낸 사건 다시 열기(`ST-031` "오탐 취소"). 응답은 새 사건 ID입니다. */
  reopenIncident(incidentId: string): Promise<IncidentReopeningResponse>;
  /** "상태 확인됨"(`ST-020` 상태를 볼 수 없음, F-ESC-10). 119 자동 신고를 멈춥니다. */
  confirmIncidentState(incidentId: string): Promise<StateConfirmationResponse>;
  /** 닫은 뒤 확인의 답(`ST-031` "119 신고"·"오탐 맞음", F-INC-10) */
  replyCloseCheck(incidentId: string, body: CloseCheckReplyRequest): Promise<CloseCheckReplyResponse>;
  /** 출동 뒤 도착 확인의 답(`ST-020` "도착함"·"가는 중"·"못 감", F-INC-11) */
  replyDispatchCheck(incidentId: string, body: DispatchCheckRequest): Promise<DispatchCheckResponse>;
  /** 대상자의 배정 목록(결과 분류 칩을 누를 수 있는 1·2차인지 보는 데 씀) */
  listRecipientAssignments(recipientId: string): Promise<RecipientAssignment[]>;
  /** 담당자용 대상자 상세(`ST-040`) */
  getRecipientDetail(recipientId: string): Promise<RecipientStaffDetail>;
  /** 사회복지사의 대상자 목록(`SW-050`, 배정된 대상자 전부, 운영 상태와 상관없이) */
  listManagedRecipients(): Promise<RecipientListItem[]>;
  /** 사회복지사의 수정 화면 값(`SW-051`, `view=edit`). 상세 주소·비상연락망·생활환경·기저질환은 오지 않습니다. */
  getRecipientEditView(recipientId: string): Promise<RecipientDetail>;
  /** 사회복지사의 대상자 등록(`SW-051`). 본인 기관에 만들고 본인이 배정됩니다. */
  createRecipient(body: RecipientCreateRequest): Promise<RecipientDetail>;
  /** 배정 후보(`SW-052`, 배정된 사회복지사). 전화번호·이메일 없음 */
  listAssignableStaff(recipientId: string): Promise<AssignableStaffItem[]>;
  /** 배정 전체 교체(`SW-052`, 배정된 사회복지사). 자신은 빼지 못합니다. */
  replaceRecipientAssignments(recipientId: string, body: RecipientAssignmentsReplaceRequest): Promise<RecipientAssignment[]>;
  /** 사회복지사의 대상자 수정(`SW-051`, 배정된 대상자만) */
  updateRecipient(recipientId: string, body: RecipientUpdateRequest): Promise<RecipientDetail>;
  /** 날짜별 활동 요약(`ST-040`). `date`가 없으면 오늘 */
  getRecipientActivity(recipientId: string, date?: string): Promise<RecipientActivity>;
  listRecipientDevices(recipientId: string): Promise<DeviceListItem[]>;
  /** `ST-040` "기기 추가": 등록 코드 발급(배정된 생활지원사). 코드 원문은 이 응답에만 있습니다. */
  issueDeviceRegistrationCode(recipientId: string, body: DeviceRegistrationCodeCreateRequest): Promise<DeviceRegistrationCodeCreateResponse>;
  /** 등록 코드 상태(대기·사용됨·만료) */
  getDeviceRegistrationCodeStatus(codeId: string): Promise<DeviceRegistrationCodeStatusResponse>;
  /** `ST-040` 기기 탭: 감지 폰 위치 라벨·표시 이름 수정(배정된 생활지원사, #958) */
  updateDevice(deviceId: string, body: { location?: CameraLocation; label?: string }): Promise<DeviceListItem>;
  /** `ST-040` 기기 탭: 감지 폰 토큰 폐기(배정된 생활지원사, #958) */
  revokeDevice(deviceId: string): Promise<DeviceRevocationResponse>;
  /** `ST-040` 기기 탭 "대상자 폰" 구역: 등록 현황(배정된 생활지원사, #958) */
  listRecipientPhones(recipientId: string): Promise<RecipientDeviceListItem[]>;
  /** 대상자 폰 등록 코드. 코드 원문은 이 응답에만 있습니다. */
  issueRecipientRegistrationCode(recipientId: string): Promise<RecipientRegistrationCodeCreateResponse>;
  /** 대상자 폰 연결 끊기 */
  revokeRecipientPhone(recipientDeviceId: string): Promise<RecipientDeviceRevocationResponse>;
  /** `ST-040` 보호자 탭: 연결 중인 보호자(배정된 사회복지사, #958) */
  listRecipientGuardians(recipientId: string): Promise<RecipientGuardian[]>;
  /** 보호자 초대 코드 목록 */
  listGuardianInvites(recipientId: string): Promise<GuardianInviteListItem[]>;
  /** 보호자 초대 코드 만들기. 코드 원문은 이 응답에만 있습니다. */
  createGuardianInvite(recipientId: string): Promise<GuardianInviteCreateResponse>;
  /** 보호자 초대 코드 취소 */
  cancelGuardianInvite(inviteId: string): Promise<void>;
  /** 보호자 연결 끊기 */
  unlinkGuardian(guardianId: string): Promise<void>;
  /** PDF 업로드(`CW-030`). 대상자는 배정된 사람만. */
  uploadDocument(recipientId: string, file: File): Promise<DocumentUploadResponse>;
  /** 문서 추출 진행·결과(`CW-030`·`CW-031`) */
  getDocument(documentId: string): Promise<DocumentDetailResponse>;
  /** 추출 결과 확인 완료(`CW-031`) */
  confirmVisitLog(visitLogId: string, duplicateResolution?: DuplicateResolution | null): Promise<VisitLogConfirmationResponse>;
  /** 안부확인 입력 항목 정의(`CW-020`이 폼을 그림) */
  getVisitLogSchema(): Promise<VisitLogSchemaResponse>;
  /** 안부확인 저장(`CW-020`). 중복이면 409 `VISIT_LOG_DUPLICATE`가 `ApiError`로 던져지고, `CW-021`에서 고른 값으로 다시 부릅니다. */
  createVisitLog(body: VisitLogCreateRequest): Promise<VisitLogSaveResponse>;
  /** 안부확인 기록 1건(`ST-050`, `CW-021`의 기존 기록) */
  getVisitLog(visitLogId: string): Promise<VisitLogDetail>;
  /** 내 알림함 한 쪽(`CM-050`, 커서 방식, 최신순). 긴급·일반은 `channel`로 거릅니다. */
  listNotifications(query?: notifications.NotificationInboxQueryInput): Promise<notifications.NotificationInboxPage>;
  /** 안부확인 목록 한 쪽(`CW-040`, 커서 방식). 확인 전이 위, 그 안에서 방문일 최신순 */
  listVisitLogs(query?: VisitLogListQueryInput): Promise<VisitLogListPage>;
  /** 안부확인 수정(`CW-020` 수정 모드, 작성자) */
  updateVisitLog(visitLogId: string, body: VisitLogUpdateRequest): Promise<VisitLogDetail>;
  /** 안부확인 취소(`ST-050`, 작성자) */
  cancelVisitLog(visitLogId: string): Promise<VisitLogCancellationResponse>;
  /** 사건·응답 통계(`SW-040`, 사회복지사). 기간은 `from` 이상·`to` 미만 */
  getStatistics(query: StatisticsQueryInput): Promise<StatisticsResponse>;
  /** 보고서 목록 한 쪽(`SW-020`, 커서 방식) */
  listReports(query?: ReportListQueryInput): Promise<ReportListPage>;
  /** 보호자의 보고서 목록(`GD-030`)과 보기(`GD-031`) */
  listGuardianReports(query?: ReportListQueryInput): Promise<reports.GuardianReportListPage>;
  getGuardianReport(reportId: string): Promise<GuardianReportDetail>;
  /** 보고서 상세(`SW-030`) */
  getReport(reportId: string): Promise<ReportDetail>;
  /** 보고서 문장 고치기(`SW-030`·`SW-031`) */
  editReport(reportId: string, body: ReportEditRequest): Promise<ReportDetail>;
  /** 이전 판·수정 내역 */
  listReportRevisions(reportId: string): Promise<ReportRevisionsResponse>;
  /** 전달본 미리 보기(`SW-034`)와 받는 곳 */
  previewReport(reportId: string, audience: ReportPreviewAudience): Promise<ReportPreviewResponse>;
  /** 일괄 승인(`SW-020`) */
  approveReports(reportIds: string[]): Promise<ReportBulkApprovalResponse>;
  askReport(body: ChatQuestionRequest): Promise<ChatAnswer>;
  /** 보고서 반려(`SW-032`) */
  rejectReport(reportId: string, reason: string): Promise<reports.ReportRejectionResponse>;
  /** 보완 완료(`ST-071`)와 다시 생성. 보고서를 다시 만듭니다. 사건 보고서의 보완 완료는 담당자 입력 칸을 함께 보냅니다. */
  regenerateReport(reportId: string, supplement?: IncidentReportSupplement): Promise<reports.ReportRegenerationResponse>;
  /** 전달 현황(`SW-033`) */
  listReportDeliveries(reportId: string): Promise<ReportDeliveriesResponse>;
  /** 실패한 전달 다시 보내기(`SW-033`) */
  resendReport(reportId: string): Promise<ReportResendResponse>;
  /** 기관에 보낸 PDF(`SW-033`) */
  getDeliveryAttachment(deliveryId: string): Promise<Blob>;
  /** 보고서 승인(`SW-030`). 본문 없음. 409는 서버 문구가 담긴 `ApiError` */
  approveReport(reportId: string): Promise<ReportApprovalResponse>;
  /** 푸시(FCM) 토큰 등록(`POST /push-tokens`). 같은 토큰은 서버가 덮어씁니다. */
  registerPushToken(body: PushTokenRegisterRequest): Promise<PushTokenRegisterResponse>;
  /** 서버 없이 본 기록 올리기(`POST /offline-view-logs`, F-OPS-07) */
  recordOfflineViewLog(body: OfflineViewLogRequest): Promise<OfflineViewLogResponse>;
  /** 알림 권한·"긴급" 채널 상태 보고(`PATCH /push-tokens/{pushTokenId}`). */
  updatePushToken(pushTokenId: string, body: PushTokenUpdateRequest): Promise<void>;
}

/** `session`은 접근 토큰을 쥔 쪽입니다. 로그인·갱신은 토큰 없이, 나머지는 토큰을 싣고 부릅니다. */
export function createCareApi(config: HttpConfig, session: SessionPort): CareApi {
  const open: Http = createHttp(config);
  const authed: Http = createHttp(config, session);
  return {
    auth: {
      login: (body) => auth.login(open, body),
      refreshTokens: (refreshToken) => auth.refreshTokens(open, refreshToken),
      signup: (body) => signup.signup(open, body),
      signupGuardian: (body) => signup.signupGuardian(open, body),
      listAgencyOptions: () => signup.listAgencyOptions(open),
    },
    logout: (pushTokenId) => auth.logout(authed, pushTokenId),
    getMe: () => users.getMe(authed),
    reapplySignup: (body) => signup.reapply(authed, body),
    changeMyPassword: (body) => users.changeMyPassword(authed, body),
    getHomeSummary: () => users.getHomeSummary(authed),
    getMyAbsence: () => users.getMyAbsence(authed),
    setMyAbsence: (body) => users.setMyAbsence(authed, body),
    clearMyAbsence: () => users.clearMyAbsence(authed),
    listDashboardRecipients: () => recipients.listDashboardRecipients(authed),
    listPreparingRecipients: () => recipients.listPreparingRecipients(authed),
    listOfflineCache: () => recipients.listOfflineCache(authed),
    listAllDashboardRecipients: () => recipients.listAllDashboardRecipients(authed),
    getDashboard: () => recipients.getDashboard(authed),
    listGuardianRecipients: () => recipients.listGuardianRecipients(authed),
    linkGuardian: (body) => recipients.linkGuardian(authed, body),
    listIncidents: (query) => incidents.listIncidents(authed, query),
    listAllIncidents: (query) => incidents.listAllIncidents(authed, query),
    getIncident: (incidentId) => incidents.getIncident(authed, incidentId),
    getGuardianIncident: (incidentId) => incidents.getGuardianIncident(authed, incidentId),
    getIncidentDetail: (incidentId) => incidents.getIncidentDetail(authed, incidentId),
    getIncidentClips: (incidentId) => incidents.getIncidentClips(authed, incidentId),
    getNotificationContent: (notificationId) => incidents.getNotificationContent(authed, notificationId),
    reportNotificationEvent: (notificationId, body) => incidents.reportNotificationEvent(authed, notificationId, body),
    getEmergencyBand: (incidentId, ackToken) => incidents.getEmergencyBand(open, incidentId, ackToken),
    extendContactView: (incidentId) => incidents.extendContactView(authed, incidentId),
    issueLiveTokens: (incidentId) => incidents.issueLiveTokens(authed, incidentId),
    extendLive: (incidentId) => incidents.extendLive(authed, incidentId),
    recordAction: (incidentId, body) => incidents.recordAction(authed, incidentId, body),
    getIncidentTimeline: (incidentId) => incidents.getIncidentTimeline(authed, incidentId),
    addTimelineNote: (incidentId, body) => incidents.addTimelineNote(authed, incidentId, body),
    saveIncidentOutcome: (incidentId, body) => incidents.saveIncidentOutcome(authed, incidentId, body),
    reopenIncident: (incidentId) => incidents.reopenIncident(authed, incidentId),
    confirmIncidentState: (incidentId) => incidents.confirmIncidentState(authed, incidentId),
    replyCloseCheck: (incidentId, body) => incidents.replyCloseCheck(authed, incidentId, body),
    replyDispatchCheck: (incidentId, body) => incidents.replyDispatchCheck(authed, incidentId, body),
    listRecipientAssignments: (recipientId) => recipients.listRecipientAssignments(authed, recipientId),
    getRecipientDetail: (recipientId) => recipients.getRecipientDetail(authed, recipientId),
    listManagedRecipients: () => recipients.listManagedRecipients(authed),
    getRecipientEditView: (recipientId) => recipients.getRecipientEditView(authed, recipientId),
    createRecipient: (body) => recipients.createRecipient(authed, body),
    listAssignableStaff: (recipientId) => recipients.listAssignableStaff(authed, recipientId),
    replaceRecipientAssignments: (recipientId, body) => recipients.replaceRecipientAssignments(authed, recipientId, body),
    updateRecipient: (recipientId, body) => recipients.updateRecipient(authed, recipientId, body),
    getRecipientActivity: (recipientId, date) => recipients.getRecipientActivity(authed, recipientId, date),
    listRecipientDevices: (recipientId) => recipients.listRecipientDevices(authed, recipientId),
    issueDeviceRegistrationCode: (recipientId, body) => recipients.issueDeviceRegistrationCode(authed, recipientId, body),
    getDeviceRegistrationCodeStatus: (codeId) => recipients.getDeviceRegistrationCodeStatus(authed, codeId),
    updateDevice: (deviceId, body) => recipientManage.updateDevice(authed, deviceId, body),
    revokeDevice: (deviceId) => recipientManage.revokeDevice(authed, deviceId),
    listRecipientPhones: (recipientId) => recipientManage.listRecipientPhones(authed, recipientId),
    issueRecipientRegistrationCode: (recipientId) => recipientManage.issueRecipientRegistrationCode(authed, recipientId),
    revokeRecipientPhone: (recipientDeviceId) => recipientManage.revokeRecipientPhone(authed, recipientDeviceId),
    listRecipientGuardians: (recipientId) => recipientManage.listRecipientGuardians(authed, recipientId),
    listGuardianInvites: (recipientId) => recipientManage.listGuardianInvites(authed, recipientId),
    createGuardianInvite: (recipientId) => recipientManage.createGuardianInvite(authed, recipientId),
    cancelGuardianInvite: (inviteId) => recipientManage.cancelGuardianInvite(authed, inviteId),
    unlinkGuardian: (guardianId) => recipientManage.unlinkGuardian(authed, guardianId),
    uploadDocument: (recipientId, file) => documents.uploadDocument(authed, recipientId, file),
    getDocument: (documentId) => documents.getDocument(authed, documentId),
    confirmVisitLog: (visitLogId, duplicateResolution) => documents.confirmVisitLog(authed, visitLogId, duplicateResolution),
    getVisitLogSchema: () => visitLogs.getVisitLogSchema(authed),
    createVisitLog: (body) => visitLogs.createVisitLog(authed, body),
    getVisitLog: (visitLogId) => visitLogs.getVisitLog(authed, visitLogId),
    listVisitLogs: (query) => visitLogs.listVisitLogs(authed, query),
    listNotifications: (query) => notifications.listNotifications(authed, query),
    updateVisitLog: (visitLogId, body) => visitLogs.updateVisitLog(authed, visitLogId, body),
    cancelVisitLog: (visitLogId) => visitLogs.cancelVisitLog(authed, visitLogId),
    getStatistics: (query) => statistics.getStatistics(authed, query),
    listReports: (query) => reports.listReports(authed, query),
    listGuardianReports: (query) => reports.listGuardianReports(authed, query),
    getGuardianReport: (reportId) => reports.getGuardianReport(authed, reportId),
    getReport: (reportId) => reports.getReport(authed, reportId),
    editReport: (reportId, body) => reports.editReport(authed, reportId, body),
    listReportRevisions: (reportId) => reports.listReportRevisions(authed, reportId),
    previewReport: (reportId, audience) => reports.previewReport(authed, reportId, audience),
    approveReports: (reportIds) => reports.approveReports(authed, reportIds),
    askReport: (body) => chat.askReport(authed, body),
    listReportDeliveries: (reportId) => reports.listReportDeliveries(authed, reportId),
    resendReport: (reportId) => reports.resendReport(authed, reportId),
    getDeliveryAttachment: (deliveryId) => reports.getDeliveryAttachment(authed, deliveryId),
    approveReport: (reportId) => reports.approveReport(authed, reportId),
    rejectReport: (reportId, reason) => reports.rejectReport(authed, reportId, reason),
    regenerateReport: (reportId, supplement) => reports.regenerateReport(authed, reportId, supplement),
    registerPushToken: (body) => pushTokens.registerPushToken(authed, body),
    recordOfflineViewLog: (body) => offlineViewLogs.recordOfflineViewLog(authed, body),
    updatePushToken: (pushTokenId, body) => pushTokens.updatePushToken(authed, pushTokenId, body),
  };
}
