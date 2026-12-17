import type { DeviceEvent } from "@ai-care/contracts";
import { API_PREFIX, SIMULATOR_APP_VERSION, STATE_CHECK_TIMEOUT_MS } from "./defaults.js";

// 감지 이벤트를 보내는 HTTP 클라이언트 (`POST /api/v1/devices/{deviceId}/events`, 명세 6장 3-1)와
// 사건 모드를 유지할지 묻는 조회 (`GET /api/v1/devices/{deviceId}/state`, 명세 6장 2-3),
// 감지 설정의 설정 버전 조회 (`GET /api/v1/devices/{deviceId}/config`, 명세 6장 3-9, #95).
// 토큰은 `Authorization` 헤더에만 싣고, 오류 문장·반환값에 넣지 않습니다.

export type FetchLike = (input: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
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

/** `GET /devices/{deviceId}/state`의 답. 서버가 `INCIDENT_MODE_STOP`을 보낼 때와 같은 판정입니다. */
export interface DeviceStateResult {
  status: number;
  isOk: boolean;
  /** 사건 모드를 유지해야 하면 true. 실패하면 null */
  incidentMode: boolean | null;
  /** 사건 모드를 유지하는 사건. 없거나 실패하면 null */
  incidentId: string | null;
  errorCode: string | null;
}

/** `GET /devices/{deviceId}/config`에서 쓰는 값. 시뮬레이터는 설정 버전만 씁니다. */
export interface DeviceConfigResult {
  status: number;
  isOk: boolean;
  /** 서버의 지금 설정 버전. 실패하면 null */
  configVersion: string | null;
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

export function parseStateResponse(status: number, text: string): DeviceStateResult {
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // JSON이 아닌 응답은 실패로 봅니다.
  }
  const data = isRecord(body) ? body.data : null;
  const error = isRecord(body) ? body.error : null;
  const isOk = status >= 200 && status < 300 && isRecord(data) && typeof data.incidentMode === "boolean";
  return {
    status,
    isOk,
    incidentMode: isOk && isRecord(data) ? data.incidentMode === true : null,
    incidentId: isOk && isRecord(data) && typeof data.incidentId === "string" ? data.incidentId : null,
    errorCode: isRecord(error) && typeof error.code === "string" ? error.code : null,
  };
}

export function parseConfigResponse(status: number, text: string): DeviceConfigResult {
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // JSON이 아닌 응답은 실패로 봅니다.
  }
  const data = isRecord(body) ? body.data : null;
  const error = isRecord(body) ? body.error : null;
  const configVersion = isRecord(data) && typeof data.configVersion === "string" && data.configVersion.length > 0 ? data.configVersion : null;
  const isOk = status >= 200 && status < 300 && configVersion !== null;
  return { status, isOk, configVersion: isOk ? configVersion : null, errorCode: isRecord(error) && typeof error.code === "string" ? error.code : null };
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
    /** 서버가 `STATE_CHECK_TIMEOUT_MS` 안에 답하지 않으면 던집니다(부르는 쪽은 실패와 같게 다룸). */
    async getDeviceState(): Promise<DeviceStateResult> {
      const response = await options.fetch(`${base}${API_PREFIX}/devices/${options.deviceId}/state`, {
        method: "GET",
        headers: { Authorization: `Bearer ${options.token}`, "X-App-Version": options.appVersion ?? SIMULATOR_APP_VERSION },
        signal: AbortSignal.timeout(STATE_CHECK_TIMEOUT_MS),
      });
      return parseStateResponse(response.status, await response.text());
    },
    /** 감지 설정을 받아 설정 버전을 꺼냅니다. 시간 제한은 상태 조회와 같습니다. */
    async getDeviceConfig(): Promise<DeviceConfigResult> {
      const response = await options.fetch(`${base}${API_PREFIX}/devices/${options.deviceId}/config`, {
        method: "GET",
        headers: { Authorization: `Bearer ${options.token}`, "X-App-Version": options.appVersion ?? SIMULATOR_APP_VERSION },
        signal: AbortSignal.timeout(STATE_CHECK_TIMEOUT_MS),
      });
      return parseConfigResponse(response.status, await response.text());
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
