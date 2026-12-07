import type { DeviceEvent } from "@ai-care/contracts";
import { API_PREFIX, SIMULATOR_APP_VERSION } from "./defaults.js";

// 감지 이벤트를 보내는 HTTP 클라이언트 (`POST /api/v1/devices/{deviceId}/events`, 명세 6장 3-1).
// 토큰은 `Authorization` 헤더에만 싣고, 오류 문장·반환값에 넣지 않습니다.

export type FetchLike = (input: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  status: number;
  text(): Promise<string>;
}>;

export interface EventResult {
  /** HTTP 상태. 201은 처음 받음, 200은 같은 이벤트 ID를 다시 보낸 것 */
  status: number;
  isOk: boolean;
  /** 낙상 접수 응답. 실패하면 null */
  incident: { incidentId: string; merged: boolean; incidentMode: boolean } | null;
  /** 실패 응답의 오류 코드(`AUTH_TOKEN_INVALID` 등). 없으면 null */
  errorCode: string | null;
}

export interface ApiClientOptions {
  baseUrl: string;
  deviceId: string;
  token: string;
  fetch: FetchLike;
  appVersion?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function parseEventResponse(status: number, text: string): EventResult {
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // JSON이 아닌 응답(프록시 오류 등)은 코드 없이 상태만 돌려줍니다.
  }
  const isOk = status >= 200 && status < 300;
  const data = isRecord(body) ? body.data : null;
  const error = isRecord(body) ? body.error : null;
  const incident =
    isOk && isRecord(data) && typeof data.incidentId === "string"
      ? { incidentId: data.incidentId, merged: data.merged === true, incidentMode: data.incidentMode === true }
      : null;
  return { status, isOk, incident, errorCode: isRecord(error) && typeof error.code === "string" ? error.code : null };
}

export function createApiClient(options: ApiClientOptions) {
  const base = options.baseUrl.replace(/\/+$/, "");
  return {
    eventsUrl: `${base}${API_PREFIX}/devices/${options.deviceId}/events`,
    async postEvent(event: DeviceEvent): Promise<EventResult> {
      const response = await options.fetch(`${base}${API_PREFIX}/devices/${options.deviceId}/events`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${options.token}`,
          "X-App-Version": options.appVersion ?? SIMULATOR_APP_VERSION,
        },
        body: JSON.stringify(event),
      });
      return parseEventResponse(response.status, await response.text());
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
