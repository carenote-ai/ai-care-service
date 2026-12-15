// 시험용 가짜 서버. #82 서버의 규칙 가운데 admin-web이 기대는 것만 흉내 냅니다:
// `clientType: ADMIN_WEB`이면 `ADMIN`만 통과(403 `AUTH_ROLE_FORBIDDEN`), 갱신 토큰은 쿠키로만(브라우저 스크립트는 읽지 못함),
// 쿠키로 부르는 요청은 `X-Requested-With: carenote-web`이 있어야 함.
// 쿠키 저장소는 이 객체 안에만 있어 `document.cookie`에 보이지 않습니다(HttpOnly와 같음). 새로 고침 시험은 같은 서버를 다시 씁니다.

export interface Account {
  loginId: string;
  password: string;
  id: string;
  name: string;
  role: "ADMIN" | "CARE_WORKER";
}

const ACCOUNTS: Account[] = [
  { loginId: "TEST-A01", password: "test-only-password", id: "00000000-0000-4000-8000-0000000000a1", name: "관리자", role: "ADMIN" },
  { loginId: "TEST-S01", password: "test-only-password", id: "00000000-0000-4000-8000-0000000000b1", name: "담당자", role: "CARE_WORKER" },
];

export const TEST_PASSWORD = "test-only-password";

export interface Recorded {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

export function json(status: number, body: unknown): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export function error(status: number, code: string, message: string): Response {
  return json(status, { error: { code, message, details: null, traceId: "00000000-0000-4000-8000-000000000000" } });
}

/** `FakeServer.on`으로 더하는 가짜 경로가 받는 것. 로그인한(접근 토큰이 맞는) 요청만 여기까지 옵니다. */
export interface FakeRequest {
  account: Account;
  /** `/api/v1`을 뺀 경로(쿼리 제외) */
  path: string;
  url: URL;
  body: unknown;
}

export type FakeHandler = (request: FakeRequest) => Response | Promise<Response>;

export class FakeServer {
  /** 브라우저 쿠키 저장소 대신. 스크립트에서 보이지 않습니다. */
  private cookieJar: string | null = null;
  private readonly refreshTokens = new Map<string, Account>();
  private readonly accessTokens = new Map<string, Account>();
  private seq = 0;
  readonly requests: Recorded[] = [];
  /** 다음 `/users/me`를 만료(401 `AUTH_TOKEN_EXPIRED`)로 답합니다. */
  expireNextAccess = false;
  /** `expireAllAccess` 뒤로 만료(401 `AUTH_TOKEN_EXPIRED`)로 답할 접근 토큰 */
  private readonly expiredAccess = new Set<string>();
  recipients = [
    {
      id: "00000000-0000-4000-8000-0000000000c1",
      recipientCode: "TEST-R01",
      name: "가상대상자01",
      status: "ACTIVE",
      addressRegion: "서울 가상구",
      careGroup: "GENERAL",
      agencyId: "00000000-0000-4000-8000-0000000000d1",
      serviceStartDate: "2026-12-01",
      addressCheckRequiredAt: null,
    },
  ];

  private readonly handlers = new Map<string, FakeHandler>();

  /**
   * 화면 시험용 가짜 경로를 더하는 확장 지점입니다. 화면 PR은 이 파일을 고치지 않고 자기 시험(또는 `testing/fake/<기능>.ts`)에서 등록합니다.
   * 인증(접근 토큰)을 확인한 뒤, 기본 경로에 없을 때만 불립니다. 같은 메서드·경로를 다시 등록하면 덮어씁니다.
   * 예: `server.on("GET", "/signup-requests", () => json(200, { data: [], meta: { traceId: "t", nextCursor: null } }))`
   */
  on(method: string, path: string, handler: FakeHandler): this {
    this.handlers.set(`${method.toUpperCase()} ${path}`, handler);
    return this;
  }

  /** 같은 브라우저의 다른 앱(로컬 care-app, 포트만 다름)이 이 계정으로 로그인해 쿠키를 남긴 상태를 만듭니다. */
  signInFromOtherApp(loginId: string): void {
    const account = ACCOUNTS.find((a) => a.loginId === loginId);
    if (!account) throw new Error(`없는 계정: ${loginId}`);
    const refresh = `refresh-${++this.seq}`;
    this.refreshTokens.set(refresh, account);
    this.cookieJar = refresh;
  }

  /** 지금까지 준 접근 토큰을 모두 만료시킵니다(여러 요청·여러 탭이 동시에 만료를 만나는 경우). */
  expireAllAccess(): void {
    for (const token of this.accessTokens.keys()) this.expiredAccess.add(token);
  }

  get hasCookie(): boolean {
    return this.cookieJar !== null;
  }

  private issueAccess(account: Account) {
    const token = `access-${++this.seq}`;
    this.accessTokens.set(token, account);
    return { accessToken: token, accessTokenExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString() };
  }

  private bearer(headers: Record<string, string>): Account | null {
    const auth = headers.authorization;
    if (!auth?.startsWith("Bearer ")) return null;
    return this.accessTokens.get(auth.slice(7)) ?? null;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input), "http://admin.localhost");
    const method = init?.method ?? "GET";
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers as Record<string, string>) ?? {})) headers[k.toLowerCase()] = v;
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const path = url.pathname.replace(/^\/api\/v1/, "");
    this.requests.push({ method, path: `${path}${url.search}`, headers, body });

    if (method === "POST" && path === "/auth/sessions") {
      const b = body as { loginId: string; password: string; clientType: string; tokenDelivery?: string };
      if (b.clientType === "ADMIN_WEB" && b.tokenDelivery !== "COOKIE") return error(400, "VALIDATION_FAILED", "입력값을 확인해 주세요.");
      const account = ACCOUNTS.find((a) => a.loginId === b.loginId && a.password === b.password);
      if (!account) return error(401, "AUTH_INVALID_CREDENTIALS", "로그인 ID 또는 비밀번호가 맞지 않습니다.");
      if (b.clientType === "ADMIN_WEB" && account.role !== "ADMIN") return error(403, "AUTH_ROLE_FORBIDDEN", "이 앱에서 쓸 수 없는 계정입니다.");
      const refresh = `refresh-${++this.seq}`;
      this.refreshTokens.set(refresh, account);
      this.cookieJar = refresh;
      return json(200, {
        data: {
          ...this.issueAccess(account),
          refreshToken: null,
          refreshTokenExpiresAt: new Date(Date.now() + 14 * 86_400_000).toISOString(),
          accountStatus: "ACTIVE",
          mustChangePassword: false,
        },
        meta: { traceId: "t" },
      });
    }
    if (method === "POST" && path === "/auth/tokens") {
      if (headers["x-requested-with"] !== "carenote-web") return error(401, "AUTH_TOKEN_INVALID", "다시 로그인해 주세요.");
      const account = this.cookieJar ? this.refreshTokens.get(this.cookieJar) : undefined;
      if (!account) return error(401, "AUTH_TOKEN_INVALID", "다시 로그인해 주세요.");
      // 갱신할 때마다 쿠키의 갱신 토큰을 새 값으로 바꾸고 직전 값은 지웁니다(부록 B 335번).
      this.refreshTokens.delete(this.cookieJar!);
      const next = `refresh-${++this.seq}`;
      this.refreshTokens.set(next, account);
      this.cookieJar = next;
      return json(200, {
        data: { ...this.issueAccess(account), refreshToken: null, refreshTokenExpiresAt: new Date(Date.now() + 14 * 86_400_000).toISOString() },
        meta: { traceId: "t" },
      });
    }
    if (this.expiredAccess.has(headers.authorization?.slice(7) ?? "")) return error(401, "AUTH_TOKEN_EXPIRED", "로그인이 만료됐습니다.");
    const account = this.bearer(headers);
    if (!account) return error(401, "AUTH_TOKEN_MISSING", "로그인이 필요합니다.");
    if (method === "DELETE" && path === "/auth/sessions/current") {
      if (this.cookieJar) this.refreshTokens.delete(this.cookieJar);
      this.cookieJar = null;
      return json(204, null);
    }
    if (method === "GET" && path === "/users/me") {
      if (this.expireNextAccess) {
        this.expireNextAccess = false;
        this.accessTokens.delete(headers.authorization!.slice(7));
        return error(401, "AUTH_TOKEN_EXPIRED", "로그인이 만료됐습니다.");
      }
      return json(200, {
        data: { id: account.id, name: account.name, role: account.role, status: "ACTIVE", agencyName: null, hasAlertAssignment: false, mustChangePassword: false },
        meta: { traceId: "t" },
      });
    }
    if (method === "GET" && path === "/recipients") {
      if (account.role !== "ADMIN") return error(403, "FORBIDDEN", "권한이 없습니다.");
      return json(200, { data: this.recipients, meta: { traceId: "t", nextCursor: null } });
    }
    const handler = this.handlers.get(`${method.toUpperCase()} ${path}`);
    if (handler) return handler({ account, path, url, body });
    return error(404, "NOT_FOUND", "없습니다.");
  };
}
