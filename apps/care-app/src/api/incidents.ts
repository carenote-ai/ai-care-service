import {
  ActionResponse as ActionResponseSchema,
  GuardianIncidentDetail as GuardianIncidentDetailSchema,
  type GuardianIncidentDetail,
  IncidentOutcomeResponse as IncidentOutcomeResponseSchema,
  IncidentReopeningResponse as IncidentReopeningResponseSchema,
  StateConfirmationResponse as StateConfirmationResponseSchema,
  type StateConfirmationResponse,
  LiveExtensionResponse as LiveExtensionResponseSchema,
  type LiveExtensionResponse,
  LiveTokenResponse as LiveTokenResponseSchema,
  type LiveTokenResponse,
  type IncidentReopeningResponse,
  CloseCheckReplyResponse as CloseCheckReplyResponseSchema,
  type CloseCheckReplyRequest,
  type CloseCheckReplyResponse,
  DispatchCheckResponse as DispatchCheckResponseSchema,
  type DispatchCheckRequest,
  type DispatchCheckResponse,
  type ContactViewExtensionResponse,
  type NotificationContentResponse,
  type IncidentOutcomeRequest,
  type EmergencyBandResponse,
  HEADERS,
  TimelineEntry as TimelineEntrySchema,
  type TimelineEntry,
  TimelineNoteCreateResponse as TimelineNoteCreateResponseSchema,
  type TimelineNoteCreateRequest,
  type TimelineNoteCreateResponse,
} from "@ai-care/contracts";
import { NetworkError, type Http } from "./client.js";
import type {
  ActionRequest,
  ActionResponse,
  IncidentClipsResponse,
  IncidentDetail,
  IncidentListItem,
  IncidentListPage,
  IncidentListQuery,
  IncidentSummary,
  NotificationEventRequest,
  NotificationEventResponse,
} from "./types.js";

/** 쿼리 문자열. 값이 없는 거르기는 싣지 않고, 상태는 여러 번 싣습니다. */
export function incidentListSearch(query: IncidentListQuery): string {
  const params = new URLSearchParams();
  for (const status of query.status ?? []) params.append("status", status);
  if (query.type) params.set("type", query.type);
  if (query.from) params.set("from", query.from);
  if (query.to) params.set("to", query.to);
  if (query.recipientId) params.set("recipientId", query.recipientId);
  if (query.cursor) params.set("cursor", query.cursor);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  const text = params.toString();
  return text ? `?${text}` : "";
}

/** `GET /incidents` (사건 목록, 커서 방식). 다음 쪽은 응답 `meta.nextCursor`를 `cursor`로 보냅니다. */
export async function listIncidents(http: Http, query: IncidentListQuery = {}): Promise<IncidentListPage> {
  const page = await http.requestPage<IncidentListItem[]>("GET", `/incidents${incidentListSearch(query)}`);
  return { items: page.data, nextCursor: page.meta.nextCursor ?? null };
}

/** 목록 한 쪽의 최대 건수(공통 규약 "목록은 커서 방식, `limit` 최대 100"). 끝까지 받을 때는 쪽 수를 줄이려고 이 값으로 요청합니다. */
export const INCIDENT_LIST_MAX_LIMIT = 100;

/**
 * 조건에 맞는 사건을 커서를 따라 끝까지 받습니다(긴급 창의 진행 중 사건 맞추기, #240). 같은 사건이 쪽 사이에 겹쳐 와도 한 번만 담습니다.
 * 서버가 같은 커서를 되풀이해 주면 무한히 부르지 않도록 거기서 멈춥니다.
 */
export async function listAllIncidents(http: Http, query: Omit<IncidentListQuery, "cursor" | "limit"> = {}): Promise<IncidentListItem[]> {
  const items = new Map<string, IncidentListItem>();
  const usedCursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: IncidentListPage = await listIncidents(http, { ...query, limit: INCIDENT_LIST_MAX_LIMIT, ...(cursor ? { cursor } : {}) });
    for (const item of page.items) items.set(item.id, item);
    cursor = page.nextCursor && !usedCursors.has(page.nextCursor) ? page.nextCursor : null;
    if (cursor) usedCursors.add(cursor);
  } while (cursor);
  return [...items.values()];
}

/** `GET /incidents/{incidentId}` (사건 상세). 사건 ID는 경로에 들어가므로 인코딩해서 붙입니다. */
export function getIncident(http: Http, incidentId: string): Promise<IncidentSummary> {
  return http.request<IncidentSummary>("GET", `/incidents/${encodeURIComponent(incidentId)}`);
}

/** 같은 경로의 보호자용 대응 현황 요약(`GD-020`). 모양이 contracts와 다르면 잘못된 진행 상황을 보이지 않도록 `NetworkError`로 던집니다. */
export async function getGuardianIncident(http: Http, incidentId: string): Promise<GuardianIncidentDetail> {
  const data = await http.request<unknown>("GET", `/incidents/${encodeURIComponent(incidentId)}`);
  const parsed = GuardianIncidentDetailSchema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/** 같은 응답의 담당자용 전체 모양(`ST-020`·`ST-031`). 보호자가 부르면 일부 필드가 빠집니다(명세 06장 3-4). */
export function getIncidentDetail(http: Http, incidentId: string): Promise<IncidentDetail> {
  return http.request<IncidentDetail>("GET", `/incidents/${encodeURIComponent(incidentId)}`);
}

/** `GET /incidents/{incidentId}/clips` (직전 10초 좌표, 명세 03 F-INC-02 3번). 보존 기간이 지났으면 `isExpired`입니다. */
export function getIncidentClips(http: Http, incidentId: string): Promise<IncidentClipsResponse> {
  return http.request<IncidentClipsResponse>("GET", `/incidents/${encodeURIComponent(incidentId)}/clips`);
}

/**
 * `GET /notifications/{notificationId}` (알림 1건의 문구, 명세 03 F-ESC-01·F-NTF-02). 받는 사람 본인만 부릅니다.
 * 이름이 든 문구라 앱은 화면에 보이는 동안만 들고 있고 저장하지 않습니다.
 */
export function getNotificationContent(http: Http, notificationId: string): Promise<NotificationContentResponse> {
  return http.request<NotificationContentResponse>("GET", `/notifications/${encodeURIComponent(notificationId)}`);
}

/** `POST /notifications/{notificationId}/events` (열람 보고, 명세 06장 3-3). */
export function reportNotificationEvent(
  http: Http,
  notificationId: string,
  body: NotificationEventRequest,
): Promise<NotificationEventResponse> {
  return http.request<NotificationEventResponse>("POST", `/notifications/${encodeURIComponent(notificationId)}/events`, { body });
}

/**
 * `GET /incidents/{incidentId}/emergency-band` (로그인 전 긴급 띠, 명세 02 F-AUTH-04 6번·05장 `CM-010` 7번, 보안 확인 전).
 * 로그인 토큰이 아니라 그 알림의 확인 토큰(`ackToken`)을 요청 헤더 `X-Ack-Token`으로 싣습니다. 주소와 쿼리에는 싣지 않습니다(부록 B 190번).
 * 사건이 끝났으면 409 `INCIDENT_ALREADY_CLOSED`입니다. 이름이 든 응답이라 앱은 화면에 보이는 동안만 들고 있습니다.
 */
export function getEmergencyBand(http: Http, incidentId: string, ackToken: string): Promise<EmergencyBandResponse> {
  return http.request<EmergencyBandResponse>("GET", `/incidents/${encodeURIComponent(incidentId)}/emergency-band`, {
    headers: { [HEADERS.ACK_TOKEN]: ackToken },
  });
}

/**
 * `POST /incidents/{incidentId}/contact-view-extensions` (조치한 본인의 열람 연장, 명세 03 F-INC-02).
 * 응답은 늘어난 마지막 시각과 연장한 횟수(contracts `ContactViewExtensionResponse`)입니다. 화면은 사건 상세를 다시 받아 그립니다.
 */
export function extendContactView(http: Http, incidentId: string): Promise<ContactViewExtensionResponse> {
  return http.request<ContactViewExtensionResponse>("POST", `/incidents/${encodeURIComponent(incidentId)}/contact-view-extensions`, { body: {} });
}

/**
 * `POST /incidents/{incidentId}/live-tokens` (실시간 열람 토큰, 명세 03 F-LIVE-01 2번, 06장 3-5). 1·2차 담당자와 공유 알림이 켜진 보호자가 부릅니다.
 * `expiresAt`은 열람이 끝나는 시각입니다. 끝났거나 조치 뒤면 403 `LIVE_ACCESS_EXPIRED`입니다.
 * 응답에 토큰이 들어 있어 화면이 떠 있는 동안만 들고 있고 저장하지 않습니다. 모양이 contracts와 다르면 남은 시간을 잘못 보이지 않도록 `NetworkError`로 던집니다.
 */
export async function issueLiveTokens(http: Http, incidentId: string): Promise<LiveTokenResponse> {
  const data = await http.request<unknown>("POST", `/incidents/${encodeURIComponent(incidentId)}/live-tokens`, { body: {} });
  const parsed = LiveTokenResponseSchema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/**
 * `POST /incidents/{incidentId}/live-extensions` (실시간 열람 연장, 명세 03 F-LIVE-01 3번). 사건이 진행 중일 때 1·2차 담당자만, 사건당 정해진 횟수까지입니다.
 * 응답은 누른 시점부터 다시 잡은 `expiresAt`과 연장한 횟수입니다. 더 늘릴 수 없으면 409 `LIVE_EXTEND_NOT_ALLOWED`입니다.
 */
export async function extendLive(http: Http, incidentId: string): Promise<LiveExtensionResponse> {
  const data = await http.request<unknown>("POST", `/incidents/${encodeURIComponent(incidentId)}/live-extensions`, { body: {} });
  const parsed = LiveExtensionResponseSchema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/**
 * `POST /incidents/{incidentId}/actions` (조치 기록, 명세 06장 3-2). 요청·응답은 contracts의 `ActionRequest`·`ActionResponse`입니다.
 * 같은 `clientRequestId`로 다시 보내면 `action`은 처음 것 그대로이고 `status`는 지금 사건 상태입니다(그 사이 119 신고로 바뀌었을 수 있음).
 * 오류: 409 `INCIDENT_ALREADY_CLOSED`(`details.status`가 현재 상태), 403 `INCIDENT_ACTION_NOT_ALLOWED`·`AUTH_ROLE_FORBIDDEN`, 400 `VALIDATION_FAILED`.
 * 응답이 contracts 스키마와 다르면(필드 빠짐·형식 다름) 저장 결과를 믿고 화면을 바꾸지 않도록 `NetworkError`로 던집니다.
 * 그러면 화면은 "저장하지 못했습니다"와 재시도를 보이고, 같은 요청 ID로 다시 보내면 서버가 처음 결과를 돌려줍니다.
 */
export async function recordAction(http: Http, incidentId: string, body: ActionRequest): Promise<ActionResponse> {
  const data = await http.request<unknown>("POST", `/incidents/${encodeURIComponent(incidentId)}/actions`, { body });
  const parsed = ActionResponseSchema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/**
 * `POST /incidents/{incidentId}/reopenings` (오탐으로 끝낸 사건 다시 열기, 명세 03 F-INC-09). 요청은 본문이 없습니다.
 * 응답은 새 사건 ID와 원래 사건 ID(contracts `IncidentReopeningResponse`)입니다. 화면은 새 사건으로 옮겨 갑니다.
 * 오류: 409 `INCIDENT_REOPEN_NOT_ALLOWED`(시간이 지남, 이미 다시 엶, 진행 중인 사건이 있음), 403 `INCIDENT_ACTION_NOT_ALLOWED`·`AUTH_ROLE_FORBIDDEN`.
 * 응답이 contracts 스키마와 다르면 새 사건을 믿고 옮겨 가지 않도록 `NetworkError`로 던집니다.
 */
export async function reopenIncident(http: Http, incidentId: string): Promise<IncidentReopeningResponse> {
  const data = await http.request<unknown>("POST", `/incidents/${encodeURIComponent(incidentId)}/reopenings`, { body: {} });
  const parsed = IncidentReopeningResponseSchema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/**
 * `POST /incidents/{incidentId}/state-confirmations` ("상태 확인됨", 명세 03 F-ESC-10, 서버 #129). 요청은 본문이 없습니다.
 * "상태를 볼 수 없음"인 사건을 회복 확인 대기로 바꿔 119 자동 신고를 멈춥니다. 이미 풀렸으면 `isConfirmed`가 거짓입니다.
 * 오류: 409 `INCIDENT_ALREADY_CLOSED`(끝난 사건), 403 `INCIDENT_ACTION_NOT_ALLOWED`·`AUTH_ROLE_FORBIDDEN`.
 * 응답이 contracts 스키마와 다르면 멈췄다고 믿지 않도록 `NetworkError`로 던집니다.
 */
export async function confirmIncidentState(http: Http, incidentId: string): Promise<StateConfirmationResponse> {
  const data = await http.request<unknown>("POST", `/incidents/${encodeURIComponent(incidentId)}/state-confirmations`, { body: {} });
  const parsed = StateConfirmationResponseSchema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/**
 * `POST /incidents/{incidentId}/close-check-replies` (닫은 뒤 확인의 답, 명세 03 F-INC-10, 서버 #135). 요청·응답은 contracts의 `CloseCheckReplyRequest`·`CloseCheckReplyResponse`입니다.
 * "119 신고"(`CALL_119`)는 조치 기록으로 저장되므로 같은 `clientRequestId`로 다시 보내면 서버가 처음 결과를 돌려줍니다.
 * 오류: 409 `INCIDENT_CHECK_NOT_PENDING`(닫은 지 `incident.reopen_window_min`이 지남), 403 `INCIDENT_ACTION_NOT_ALLOWED`(확인 요청을 받지 않음)·`AUTH_ROLE_FORBIDDEN`.
 * 응답이 contracts 스키마와 다르면 저장 결과를 믿지 않도록 `NetworkError`로 던집니다.
 */
export async function replyCloseCheck(http: Http, incidentId: string, body: CloseCheckReplyRequest): Promise<CloseCheckReplyResponse> {
  const data = await http.request<unknown>("POST", `/incidents/${encodeURIComponent(incidentId)}/close-check-replies`, { body });
  const parsed = CloseCheckReplyResponseSchema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/**
 * `POST /incidents/{incidentId}/dispatch-checks` (출동 뒤 도착 확인의 답, 명세 03 F-INC-11, 서버 #135). 요청·응답은 contracts의 `DispatchCheckRequest`·`DispatchCheckResponse`입니다.
 * 오류: 409 `INCIDENT_CHECK_NOT_PENDING`(기다리는 질문이 없음: 이미 답함, 답 시간이 지나 119 보류로 넘어감), 403 `INCIDENT_ACTION_NOT_ALLOWED`(조치한 본인이 아님)·`AUTH_ROLE_FORBIDDEN`.
 * 응답이 contracts 스키마와 다르면 저장 결과를 믿지 않도록 `NetworkError`로 던집니다.
 */
export async function replyDispatchCheck(http: Http, incidentId: string, body: DispatchCheckRequest): Promise<DispatchCheckResponse> {
  const data = await http.request<unknown>("POST", `/incidents/${encodeURIComponent(incidentId)}/dispatch-checks`, { body });
  const parsed = DispatchCheckResponseSchema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/**
 * `PUT /incidents/{incidentId}/outcome` (결과 분류, 명세 03 F-INC-04, 06장 2). 요청·응답은 contracts의 `IncidentOutcomeRequest`·`IncidentOutcomeResponse`입니다.
 * 응답은 저장한 뒤의 사건 상세 전체라 화면이 상세를 다시 부르지 않아도 됩니다.
 * 오류: 409 `INCIDENT_NOT_CLOSED`(끝나지 않은 사건), 403 `AUTH_ROLE_FORBIDDEN`·`RECIPIENT_NOT_ASSIGNED`, 400 `VALIDATION_FAILED`.
 * 응답이 contracts 스키마와 다르면 저장 결과를 믿지 않도록 `NetworkError`로 던집니다.
 */
export async function saveIncidentOutcome(http: Http, incidentId: string, body: IncidentOutcomeRequest): Promise<IncidentDetail> {
  const data = await http.request<unknown>("PUT", `/incidents/${encodeURIComponent(incidentId)}/outcome`, { body });
  const parsed = IncidentOutcomeResponseSchema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data as IncidentDetail;
}

/**
 * `GET /incidents/{incidentId}/timeline` (사건 타임라인, 명세 03 F-INC-06, 06장 8-6). 배정된 담당자가 `ST-020`·`ST-031`에서 봅니다.
 * 자동 기록은 출처 `AUTO`, 담당자 메모는 `INPUT`입니다. 응답이 contracts 스키마와 다르면 `NetworkError`로 던집니다.
 */
export async function getIncidentTimeline(http: Http, incidentId: string): Promise<TimelineEntry[]> {
  const data = await http.request<unknown>("GET", `/incidents/${encodeURIComponent(incidentId)}/timeline`);
  const rows = Array.isArray(data) ? data.map((row) => TimelineEntrySchema.safeParse(row)) : null;
  if (!rows || rows.some((row) => !row.success)) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return rows.flatMap((row) => (row.success ? [row.data] : []));
}

/**
 * `POST /incidents/{incidentId}/timeline-notes` (타임라인 메모, F-INC-06). 배정된 담당자만(아니면 403 `RECIPIENT_NOT_ASSIGNED`).
 * `notedAt`을 보내지 않으면 서버가 받은 시각입니다. 응답은 출처 `INPUT`인 메모 한 줄입니다.
 */
export async function addTimelineNote(http: Http, incidentId: string, body: TimelineNoteCreateRequest): Promise<TimelineNoteCreateResponse> {
  const parsed = TimelineNoteCreateResponseSchema.safeParse(await http.request<unknown>("POST", `/incidents/${encodeURIComponent(incidentId)}/timeline-notes`, { body }));
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}
