import { httpRequestDurationSeconds, httpRequestsTotal } from "./catalog.js";

/**
 * HTTP 요청 하나를 셉니다(필수 지표 `http_requests_total`, `http_request_duration_seconds`).
 * `route`는 경로 틀(`/api/v1/incidents/:incidentId`)이어야 합니다. 실제 경로를 넣으면 ID가 라벨이 됩니다. 맞는 경로가 없으면 `unmatched`.
 */
export function recordHttpRequest(input: {
  method: string;
  route: string | undefined;
  statusCode: number;
  durationSec: number;
}): void {
  const labels = {
    method: input.method,
    route: input.route ?? "unmatched",
    status_code: String(input.statusCode),
  };
  httpRequestsTotal.inc(labels);
  httpRequestDurationSeconds.observe(labels, input.durationSec);
}
