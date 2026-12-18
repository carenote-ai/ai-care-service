import { API_PREFIX, SIMULATOR_APP_VERSION } from "./defaults.js";
import type { FetchLike } from "./api.js";

// 대상자 폰이 부르는 도움 요청 API (명세 6장 3-2, 이슈 #170): `POST /help-requests`, `POST /help-requests/{incidentId}/cancellation`, `GET /recipient-devices/me`.
// 도움 요청은 기기 이벤트가 아니라 대상자 폰 토큰으로 보냅니다(02 F-OPS-08 표, 06장 3-1). 토큰은 `Authorization` 헤더에만 싣고 오류 문장·반환값에 넣지 않습니다.

export interface HelpRequestResult {
  status: number;
  isOk: boolean;
  incidentId: string | null;
  /** 이 시각 전까지만 취소할 수 있음. 합친 요청이거나 실패면 null */
  cancelDeadlineAt: string | null;
  isMerged: boolean;
  errorCode: string | null;
}

export interface CancelResult {
  status: number;
  isOk: boolean;
  /** 취소한 사건의 상태. 실패하면 null */
  incidentStatus: string | null;
  errorCode: string | null;
}

/** `GET /recipient-devices/me`에서 시뮬레이터가 쓰는 값 */
export interface PhoneStateResult {
  status: number;
  isOk: boolean;
  helpRequest: { incidentId: string; cancelRemainingSec: number | null; callResult: string } | null;
  hasSelfCheck: boolean;
  errorCode: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function bodyOf(text: string): { data: Record<string, unknown> | null; errorCode: string | null } {
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // JSON이 아닌 응답은 코드 없이 상태만 돌려줍니다.
  }
  const data = isRecord(body) && isRecord(body.data) ? body.data : null;
  const error = isRecord(body) && isRecord(body.error) ? body.error : null;
  return { data, errorCode: error && typeof error.code === "string" ? error.code : null };
}

const isSuccess = (status: number) => status >= 200 && status < 300;

export function parseHelpRequestResponse(status: number, text: string): HelpRequestResult {
  const { data, errorCode } = bodyOf(text);
  const isOk = isSuccess(status) && typeof data?.incidentId === "string";
  return {
    status,
    isOk,
    incidentId: isOk ? (data!.incidentId as string) : null,
    cancelDeadlineAt: isOk && typeof data!.cancelDeadlineAt === "string" ? data!.cancelDeadlineAt : null,
    isMerged: isOk && data!.isMerged === true,
    errorCode,
  };
}

export function parseCancelResponse(status: number, text: string): CancelResult {
  const { data, errorCode } = bodyOf(text);
  const isOk = isSuccess(status) && typeof data?.status === "string";
  return { status, isOk, incidentStatus: isOk ? (data!.status as string) : null, errorCode };
}

export function parsePhoneStateResponse(status: number, text: string): PhoneStateResult {
  const { data, errorCode } = bodyOf(text);
  const isOk = isSuccess(status) && data !== null;
  const help = isOk && isRecord(data!.helpRequest) ? data!.helpRequest : null;
  return {
    status,
    isOk,
    helpRequest:
      help && typeof help.incidentId === "string" && typeof help.callResult === "string"
        ? { incidentId: help.incidentId, cancelRemainingSec: typeof help.cancelRemainingSec === "number" ? help.cancelRemainingSec : null, callResult: help.callResult }
        : null,
    hasSelfCheck: isOk && isRecord(data!.selfCheck),
    errorCode,
  };
}

export interface PhoneApiClientOptions {
  baseUrl: string;
  token: string;
  fetch: FetchLike;
  appVersion?: string;
}

export function createPhoneApiClient(options: PhoneApiClientOptions) {
  const base = options.baseUrl.replace(/\/+$/, "");
  const headers = (hasBody: boolean): Record<string, string> => ({
    ...(hasBody ? { "Content-Type": "application/json" } : {}),
    Authorization: `Bearer ${options.token}`,
    "X-App-Version": options.appVersion ?? SIMULATOR_APP_VERSION,
  });
  return {
    helpRequestsUrl: `${base}${API_PREFIX}/help-requests`,
    async postHelpRequest(clientRequestId: string): Promise<HelpRequestResult> {
      const response = await options.fetch(`${base}${API_PREFIX}/help-requests`, { method: "POST", headers: headers(true), body: JSON.stringify({ clientRequestId }) });
      return parseHelpRequestResponse(response.status, await response.text());
    },
    async postCancellation(incidentId: string): Promise<CancelResult> {
      const response = await options.fetch(`${base}${API_PREFIX}/help-requests/${incidentId}/cancellation`, { method: "POST", headers: headers(false) });
      return parseCancelResponse(response.status, await response.text());
    },
    async getMe(): Promise<PhoneStateResult> {
      const response = await options.fetch(`${base}${API_PREFIX}/recipient-devices/me`, { method: "GET", headers: headers(false) });
      return parsePhoneStateResponse(response.status, await response.text());
    },
  };
}

export type PhoneApiClient = ReturnType<typeof createPhoneApiClient>;
