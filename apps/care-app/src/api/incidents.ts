import type { Http } from "./client.js";
import type {
  ActionRequest,
  ActionResponse,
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

/** `GET /incidents/{incidentId}` (사건 상세). 사건 ID는 경로에 들어가므로 인코딩해서 붙입니다. */
export function getIncident(http: Http, incidentId: string): Promise<IncidentSummary> {
  return http.request<IncidentSummary>("GET", `/incidents/${encodeURIComponent(incidentId)}`);
}

/** 같은 응답의 담당자용 전체 모양(`ST-020`·`ST-031`). 보호자가 부르면 일부 필드가 빠집니다(명세 06장 3-4). */
export function getIncidentDetail(http: Http, incidentId: string): Promise<IncidentDetail> {
  return http.request<IncidentDetail>("GET", `/incidents/${encodeURIComponent(incidentId)}`);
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
 * `POST /incidents/{incidentId}/contact-view-extensions` (조치한 본인의 열람 연장, 명세 03 F-INC-02).
 * 성공 응답의 모양을 명세가 정하지 않아 읽지 않고, 호출한 쪽이 사건 상세를 다시 받습니다.
 */
export function extendContactView(http: Http, incidentId: string): Promise<unknown> {
  return http.request<unknown>("POST", `/incidents/${encodeURIComponent(incidentId)}/contact-view-extensions`, { body: {} });
}

/**
 * `POST /incidents/{incidentId}/actions` (조치 기록, 명세 06장 3-2).
 * 같은 `clientRequestId`로 다시 보내면 서버가 처음 결과를 그대로 돌려줍니다(멱등).
 * 오류: 409 `INCIDENT_ALREADY_CLOSED`(`details.status`가 현재 상태), 403 `INCIDENT_ACTION_NOT_ALLOWED`, 400 `VALIDATION_FAILED`.
 */
export function recordAction(http: Http, incidentId: string, body: ActionRequest): Promise<ActionResponse> {
  return http.request<ActionResponse>("POST", `/incidents/${encodeURIComponent(incidentId)}/actions`, { body });
}
