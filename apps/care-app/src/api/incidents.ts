import type { Http } from "./client.js";
import type { IncidentSummary } from "./types.js";

/** `GET /incidents/{incidentId}` (사건 상세). 사건 ID는 경로에 들어가므로 인코딩해서 붙입니다. */
export function getIncident(http: Http, incidentId: string): Promise<IncidentSummary> {
  return http.request<IncidentSummary>("GET", `/incidents/${encodeURIComponent(incidentId)}`);
}
