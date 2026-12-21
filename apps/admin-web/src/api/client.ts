// API 호출의 바닥. 응답 봉투 `{ data, meta }`·`{ error }`(규약 5-3)를 풀고, 오류를 `ApiError`로 던집니다.
// care-app의 `src/api/client.ts`와 같은 규칙입니다(공통 패키지로 옮기지 않은 이유는 PR #84 본문).
// 접근 토큰이 만료돼 401 `AUTH_TOKEN_EXPIRED`이면 쿠키로 한 번 갱신하고 원래 요청을 다시 보냅니다.
import { ErrorResponse } from "@ai-care/contracts";

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly details: unknown,
    readonly traceId: string | null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** 서버에 닿지 못했거나 응답이 형식에 맞지 않을 때. */
export class NetworkError extends Error {
  constructor(message = "서버에 연결할 수 없습니다.") {
    super(message);
    this.name = "NetworkError";
  }
}

/** 403 응답인가. 화면이 "이 내용을 볼 수 없습니다"를 보일지 정할 때 씁니다. */
export function isForbidden(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}

/** 접근 토큰을 쥔 쪽(`SessionManager`)이 구현합니다. */
export interface SessionPort {
  getAccessToken(): string | null;
  /** 쿠키의 갱신 토큰으로 새 접근 토큰을 받습니다. 받았으면 true. 같은 때 여러 번 불려도 갱신은 한 번만 합니다. */
  refreshAccessToken(): Promise<boolean>;
  /** 갱신까지 실패했을 때: 로그인 화면으로 보내야 합니다. */
  handleSessionLost(): void;
}

export interface HttpConfig {
  baseUrl: string;
  fetch: typeof fetch;
}

/** 목록 응답의 `data`와 `meta`(다음 쪽 커서 `nextCursor`, 규약 5-3) */
export interface Page<T> {
  data: T;
  meta: { nextCursor?: string | null } & Record<string, unknown>;
}

export interface RequestOptions {
  body?: unknown;
  /**
   * 페이지가 바뀌거나 새로고침돼도 요청을 끝까지 보내고 응답(`Set-Cookie` 포함)을 받습니다(`fetch`의 `keepalive`).
   * 토큰 갱신에만 씁니다: 서버가 갱신 토큰을 바꾼 뒤 응답이 끊기면 브라우저에 옛 쿠키가 남아 다음 갱신에서 세션이 폐기됩니다.
   */
  keepalive?: boolean;
}

export interface Http {
  request<T>(method: string, path: string, options?: RequestOptions): Promise<T>;
  requestPage<T>(method: string, path: string, options?: RequestOptions): Promise<Page<T>>;
}

/**
 * `session`이 있으면 `Authorization`을 싣고 만료 때 한 번 갱신해 다시 보냅니다. 없으면(로그인·갱신 호출) 그대로 보냅니다.
 * 쿠키로 부르는 요청의 위조 대책 헤더(`X-Requested-With: carenote-web`, G-107)는 모든 요청에 싣습니다(#82와 같은 방식).
 */
export function createHttp(config: HttpConfig, session?: SessionPort): Http {
  async function send(method: string, path: string, body: unknown, token: string | null, keepalive = false): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json", "X-Requested-With": "carenote-web" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = `Bearer ${token}`;
    try {
      return await config.fetch(`${config.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "include",
        ...(keepalive ? { keepalive: true } : {}),
      });
    } catch {
      throw new NetworkError();
    }
  }

  async function toError(res: Response): Promise<ApiError> {
    let parsed: ErrorResponse | null;
    try {
      const result = ErrorResponse.safeParse(await res.json());
      parsed = result.success ? result.data : null;
    } catch {
      parsed = null;
    }
    return parsed
      ? new ApiError(parsed.error.code, parsed.error.message, res.status, parsed.error.details, parsed.error.traceId)
      : new ApiError("INTERNAL_ERROR", "서버에서 문제가 생겼습니다. 잠시 뒤 다시 시도해 주세요.", res.status, null, null);
  }

  async function envelope<T>(method: string, path: string, { body, keepalive }: RequestOptions): Promise<Page<T>> {
    let res = await send(method, path, body, session?.getAccessToken() ?? null, keepalive);
    if (session && res.status === 401) {
      const error = await toError(res.clone());
      if (error.code === "AUTH_TOKEN_EXPIRED" && (await session.refreshAccessToken())) {
        res = await send(method, path, body, session.getAccessToken(), keepalive);
      }
      if (res.status === 401) session.handleSessionLost();
    }
    if (!res.ok) throw await toError(res);
    // 204(로그아웃)는 본문이 없습니다.
    if (res.status === 204) return { data: null as T, meta: {} };
    try {
      const json = (await res.json()) as { data: T; meta?: Page<T>["meta"] };
      return { data: json.data, meta: json.meta ?? {} };
    } catch {
      throw new NetworkError("서버 응답을 읽을 수 없습니다.");
    }
  }

  return {
    async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
      return (await envelope<T>(method, path, options)).data;
    },
    requestPage<T>(method: string, path: string, options: RequestOptions = {}): Promise<Page<T>> {
      return envelope<T>(method, path, options);
    },
  };
}
