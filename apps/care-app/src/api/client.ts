// API 호출의 바닥. 응답 봉투 `{ data, meta }`·`{ error }`(규약 5-3)를 풀고, 오류를 `ApiError`로 던집니다.
// 접근 토큰이 만료돼 401 `AUTH_TOKEN_EXPIRED`이면 한 번 갱신하고 원래 요청을 다시 보냅니다(#83 할 일 4).
import { ClientVersionUnsupportedDetails, ErrorResponse } from "@ai-care/contracts";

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

/** 403 응답인가. 목록 화면이 "이 내용을 볼 수 없습니다"를 보일지 정할 때 씁니다. */
export function isForbidden(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}

/**
 * 볼 수 없는 대상인가. 배정·연결되지 않은 대상은 없는 대상과 같은 404로 옵니다(공통 규약 5-5, #898). 403은 볼 수 있는 대상의 동작 제한입니다.
 * 대상 하나를 읽거나 그 대상에 조치하는 곳에서 씁니다. 어느 쪽인지 화면에 구분해 알리지 않습니다.
 */
export function isInaccessible(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 403 || error.status === 404);
}

export interface HttpConfig {
  baseUrl: string;
  fetch: typeof fetch;
  appVersion: string;
  /** 서버가 이 앱 버전을 거절했을 때(403 `CLIENT_VERSION_UNSUPPORTED`) 불립니다. 업데이트 안내(`CM-091`)를 띄우는 데 씁니다. 요청은 그대로 `ApiError`로 실패합니다. */
  onVersionUnsupported?: (details: ClientVersionUnsupportedDetails) => void;
}

/** 접근 토큰을 쥔 쪽(`SessionManager`)이 구현합니다. */
export interface SessionPort {
  getAccessToken(): string | null;
  /** 갱신 토큰으로 새 접근 토큰을 받습니다. 받았으면 true. 같은 때 여러 번 불려도 갱신은 한 번만 합니다. */
  refreshAccessToken(): Promise<boolean>;
  /** 갱신까지 실패했을 때: 로그인 화면으로 보내야 합니다. */
  handleSessionLost(): void;
}

export interface RequestOptions {
  body?: unknown;
  /** 요청마다 더하는 헤더 */
  headers?: Record<string, string>;
  /**
   * 페이지가 바뀌거나 새로고침돼도 요청을 끝까지 보내고 응답(`Set-Cookie` 포함)을 받습니다(`fetch`의 `keepalive`).
   * 토큰 갱신에만 씁니다: 서버가 갱신 토큰을 바꾼 뒤 응답이 끊기면 브라우저에 옛 쿠키가 남아 다음 갱신에서 세션이 폐기됩니다.
   */
  keepalive?: boolean;
}

/** 목록 응답의 `data`와 `meta`(다음 쪽 커서 `nextCursor` 등, 규약 5-3) */
export interface Page<T> {
  data: T;
  meta: { nextCursor?: string | null } & Record<string, unknown>;
}

export interface Http {
  request<T>(method: string, path: string, options?: RequestOptions): Promise<T>;
  /** `request`와 같지만 `meta`까지 돌려줍니다(커서 목록). */
  requestPage<T>(method: string, path: string, options?: RequestOptions): Promise<Page<T>>;
  /** 응답 봉투 없이 파일 그대로 받습니다(PDF 내려받기). 오류는 `request`와 같습니다. */
  requestBlob(path: string): Promise<Blob>;
}

/**
 * `session`이 있으면 `Authorization`을 싣고 만료 때 한 번 갱신해 다시 보냅니다. 없으면(로그인·갱신 호출) 그대로 보냅니다.
 * 쿠키로 부르는 요청의 위조 대책 헤더(`X-Requested-With: carenote-web`)는 모든 요청에 싣습니다(#82와 같은 방식).
 */
export function createHttp(config: HttpConfig, session?: SessionPort): Http {
  async function send(method: string, path: string, options: RequestOptions, token: string | null): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "X-App-Version": config.appVersion,
      "X-Requested-With": "carenote-web",
      ...options.headers,
    };
    // 파일 올리기(`FormData`)는 브라우저가 경계값이 든 `Content-Type`을 직접 정합니다.
    const isForm = options.body instanceof FormData;
    if (options.body !== undefined && !isForm) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = `Bearer ${token}`;
    try {
      return await config.fetch(`${config.baseUrl}${path}`, {
        method,
        headers,
        body: options.body === undefined ? undefined : isForm ? (options.body as FormData) : JSON.stringify(options.body),
        credentials: "include",
        ...(options.keepalive ? { keepalive: true } : {}),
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

  /** 토큰이 만료됐으면 한 번 갱신해 다시 보내고, 실패 응답은 `ApiError`로 던집니다. */
  async function authorized(method: string, path: string, options: RequestOptions): Promise<Response> {
    let res = await send(method, path, options, session?.getAccessToken() ?? null);
    const first = res;
    if (session && res.status === 401) {
      const error = await toError(res.clone());
      if (error.code === "AUTH_TOKEN_EXPIRED" && (await session.refreshAccessToken())) {
        res = await send(method, path, options, session.getAccessToken());
      }
      if (res.status === 401) {
        // 토큰 문제일 때만 로그인이 풀린 것으로 봅니다. 비밀번호 확인 실패(`AUTH_INVALID_CREDENTIALS`, `PATCH /users/me`)는 화면이 입력 칸 오류로 보입니다.
        const final = res === first ? error : await toError(res.clone());
        if (final.code !== "AUTH_INVALID_CREDENTIALS") session.handleSessionLost();
      }
    }
    if (!res.ok) {
      const error = await toError(res);
      if (error.status === 403 && error.code === "CLIENT_VERSION_UNSUPPORTED") {
        const details = ClientVersionUnsupportedDetails.safeParse(error.details);
        if (details.success) config.onVersionUnsupported?.(details.data);
      }
      throw error;
    }
    return res;
  }

  async function envelope<T>(method: string, path: string, options: RequestOptions): Promise<Page<T>> {
    const res = await authorized(method, path, options);
    // 본문이 없는 성공(204, 예: 보호자 연결 끊기·초대 코드 취소)은 `data: null`입니다.
    if (res.status === 204) return { data: null as T, meta: {} };
    try {
      const body = (await res.json()) as { data: T; meta?: Page<T>["meta"] };
      return { data: body.data, meta: body.meta ?? {} };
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
    async requestBlob(path: string): Promise<Blob> {
      const res = await authorized("GET", path, {});
      try {
        return await res.blob();
      } catch {
        throw new NetworkError("서버 응답을 읽을 수 없습니다.");
      }
    },
  };
}
