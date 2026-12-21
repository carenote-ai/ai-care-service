import { randomBytes, randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createLogger,
  hashPassword,
  hashRefreshToken,
  issueAccessToken,
  loadConfig,
  ok,
  registerCommon,
  verifyAccessToken,
  type Logger,
} from "@ai-care/shared";
import { LoginResponse, Me, TokenRefreshResponse } from "@ai-care/contracts";
import { migrateUp, schema } from "@ai-care/shared/db";
import { buildApp } from "../app.js";
import { assertRecipientAccess, createAccessGuard, findRefreshTokensExpiringSoon, requireAuthUser, revokeUserRefreshTokens } from "./index.js";

// 이슈 #82 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 시간·횟수의 기대값은 설정 파일(`auth.*`)에서 읽어 계산합니다(#150 결정). 비밀번호·토큰은 시험용 무작위 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const auth = config.auth;
const SECRET = randomBytes(24).toString("hex");
const PASSWORD = `pw-${randomBytes(9).toString("hex")}`;
const WEB_ORIGIN = "https://app.example.test";
const DAY_MS = 24 * 60 * 60 * 1000;

const { agencies, auditLogs, guardians, pushTokens, recipientAssignments, recipients, refreshTokens, users } = schema;

type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type Status = (typeof users.$inferInsert)["status"];

/** 로그인 응답과 오류 응답을 함께 읽는 모양(시험에서 필요한 칸만) */
interface LoginBody {
  data: {
    accessToken: string;
    accessTokenExpiresAt: string;
    /** `COOKIE` 방식이면 `null`(시험에서는 값이 있는 경우를 주로 읽으므로 string으로 둠) */
    refreshToken: string;
    refreshTokenExpiresAt: string;
    accountStatus: string;
    mustChangePassword: boolean;
  };
  error: { code: string; message: string; details: { retryAfterSec: number }; traceId: string };
  meta: { traceId: string };
}

interface Login {
  status: number;
  body: LoginBody;
  setCookie: string | undefined;
}

describe.skipIf(!TEST_DB_URL)("로그인·토큰·권한 확인 (#82)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let guardApp: FastifyInstance;
  let passwordHash: string;
  let agencyId: string;
  const logLines: string[] = [];

  beforeAll(async () => {
    dbName = `ai_care_test_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const url = new URL(TEST_DB_URL as string);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    // 정리 때 `DROP DATABASE … WITH (FORCE)`가 닫히는 중인 연결을 끊어도 시험이 실패하지 않게 합니다(#812).
    pool.on("error", () => {});
    await migrateUp(pool);
    db = drizzle(pool, { schema });
    passwordHash = await hashPassword(PASSWORD);
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    agencyId = agency!.id;

    const logger: Logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      isDocsEnabled: true,
      auth: { db, config, jwtSecret: SECRET, webOrigins: [WEB_ORIGIN], secureCookie: true, logger },
    });

    // 다른 이슈의 라우트가 가드와 배정 확인을 어떻게 쓰는지 보이는 시험용 경로(제품 코드에는 없음)
    guardApp = Fastify({ logger: false });
    registerCommon(guardApp, { logger });
    const guard = createAccessGuard({ db, jwtSecret: SECRET });
    const workers = ["CARE_WORKER", "SOCIAL_WORKER"] as const;
    guardApp.get("/worker-only", { preHandler: guard({ roles: workers }) }, async (request) => ok(request.traceId, { userId: requireAuthUser(request).userId }));
    guardApp.get("/any-active", { preHandler: guard() }, async (request) => ok(request.traceId, { status: requireAuthUser(request).status }));
    guardApp.get("/inactive-ok", { preHandler: guard({ allowInactive: true }) }, async (request) => ok(request.traceId, { status: requireAuthUser(request).status }));
    guardApp.get("/recipients/:recipientId", { preHandler: guard({ roles: [...workers, "GUARDIAN"] }) }, async (request) => {
      const { recipientId } = request.params as { recipientId: string };
      await assertRecipientAccess(db, requireAuthUser(request), recipientId);
      return ok(request.traceId, { recipientId });
    });
    guardApp.get("/recipients/:recipientId/alert", { preHandler: guard({ roles: workers }) }, async (request) => {
      const { recipientId } = request.params as { recipientId: string };
      await assertRecipientAccess(db, requireAuthUser(request), recipientId, { alertAssigneeOnly: true });
      return ok(request.traceId, { recipientId });
    });
  });

  afterAll(async () => {
    await app?.close();
    await guardApp?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  // ── 자료와 호출 도우미 ─────────────────────────────────────────────────

  async function createUser(options: { role?: Role; status?: Status; withAgency?: boolean; mustChangePassword?: boolean; deletedAt?: Date } = {}) {
    const role = options.role ?? "CARE_WORKER";
    const loginId = `u-${randomUUID()}@example.test`;
    const [user] = await db
      .insert(users)
      .values({
        loginId,
        passwordHash,
        name: "가명담당자",
        phoneEnc: "test-only",
        role,
        status: options.status ?? "ACTIVE",
        agencyId: options.withAgency === false || role === "GUARDIAN" || role === "ADMIN" ? null : agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
        mustChangePassword: options.mustChangePassword ?? false,
        deletedAt: options.deletedAt ?? null,
      })
      .returning();
    return { id: user!.id, loginId };
  }

  async function createRecipient() {
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: `R-${randomUUID()}`,
        name: "가명대상자",
        birthDate: "1940-01-01",
        gender: "F",
        addressRegion: "테스트동",
        addressDetailEnc: "test-only",
        agencyId,
        careGroup: "GENERAL",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: "test-only",
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .returning();
    return recipient!.id;
  }

  async function login(
    loginId: string,
    options: { password?: string; clientType?: "CARE_APP" | "ADMIN_WEB"; tokenDelivery?: "BODY" | "COOKIE" } = {},
  ): Promise<Login> {
    const payload: Record<string, unknown> = { loginId, password: options.password ?? PASSWORD, clientType: options.clientType ?? "CARE_APP" };
    if (options.tokenDelivery) {
      payload.tokenDelivery = options.tokenDelivery;
    }
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/sessions", payload });
    const raw = res.headers["set-cookie"];
    return { status: res.statusCode, body: res.json(), setCookie: Array.isArray(raw) ? raw[0] : raw };
  }

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const me = (token: string) => app.inject({ method: "GET", url: "/api/v1/users/me", headers: bearer(token) });
  const refreshWithBody = (refreshToken: string) => app.inject({ method: "POST", url: "/api/v1/auth/tokens", payload: { refreshToken } });
  const errorCode = (res: { json(): unknown }) => (res.json() as { error: { code: string } }).error.code;
  const webHeaders = { "x-requested-with": "carenote-web", origin: WEB_ORIGIN };
  const cookieOf = (setCookie: string | undefined) => (setCookie ?? "").split(";")[0]!;

  async function loginOk(loginId: string, options: Parameters<typeof login>[1] = {}) {
    const result = await login(loginId, options);
    expect(result.status).toBe(200);
    return result;
  }

  async function refreshExpiry(refreshToken: string): Promise<Date> {
    const [row] = await db.select({ expiresAt: refreshTokens.expiresAt }).from(refreshTokens).where(eq(refreshTokens.tokenHash, hashRefreshToken(refreshToken)));
    return row!.expiresAt;
  }

  const within = (actual: number, expected: number, toleranceMs = 10_000) => Math.abs(actual - expected) <= toleranceMs;

  // ── 완료 조건 1: 로그인 성공 시 두 토큰, 토큰 내용에 이름·전화번호 없음 ─────

  it("로그인에 성공하면 접근 토큰과 갱신 토큰이 오고, 접근 토큰 내용은 sub·role·typ·exp뿐이다", async () => {
    const user = await createUser();
    const { status, body } = await login(user.loginId);
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ accountStatus: "ACTIVE", mustChangePassword: false });
    expect(LoginResponse.safeParse(body.data).success).toBe(true);
    expect(typeof body.data.refreshToken).toBe("string");
    expect(body.meta.traceId).toBeTruthy();

    const payload = JSON.parse(Buffer.from(body.data.accessToken.split(".")[1]!, "base64url").toString("utf8"));
    expect(Object.keys(payload).sort()).toEqual(["exp", "role", "sub", "typ"]);
    expect(payload).toMatchObject({ sub: user.id, role: "CARE_WORKER", typ: "USER" });
    expect(JSON.stringify(payload)).not.toContain("가명담당자");
    const verified = verifyAccessToken(body.data.accessToken, { secret: SECRET });
    expect(verified).toMatchObject({ ok: true, claims: { userId: user.id, role: "CARE_WORKER" } });
  });

  it("접근 토큰 유효시간은 auth.access_token_ttl_min이고, 갱신 토큰은 DB에 SHA-256 해시로만 있다", async () => {
    const user = await createUser();
    const { body } = await loginOk(user.loginId);
    const expiresAt = new Date(body.data.accessTokenExpiresAt).getTime();
    expect(within(expiresAt, Date.now() + auth.access_token_ttl_min * 60_000)).toBe(true);

    const rows = await db.select().from(refreshTokens).where(eq(refreshTokens.userId, user.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tokenHash).toBe(hashRefreshToken(body.data.refreshToken));
    expect(rows[0]!.tokenHash).not.toContain(body.data.refreshToken);
    expect(rows[0]!.revokedAt).toBeNull();
  });

  it("로그인 응답에 임시 비밀번호 여부와 승인 대기 상태가 실린다", async () => {
    const temp = await createUser({ mustChangePassword: true });
    const pending = await createUser({ status: "PENDING" });
    expect((await loginOk(temp.loginId)).body.data.mustChangePassword).toBe(true);
    expect((await loginOk(pending.loginId)).body.data.accountStatus).toBe("PENDING");
  });

  it("OpenAPI 문서에 인증 경로가 보인다", async () => {
    const res = await app.inject({ method: "GET", url: "/api/docs/json" });
    expect(res.statusCode).toBe(200);
    const paths = Object.keys(res.json().paths);
    expect(paths).toEqual(expect.arrayContaining(["/api/v1/auth/sessions", "/api/v1/auth/tokens", "/api/v1/auth/sessions/current", "/api/v1/users/me"]));
  });

  // ── 완료 조건 2: 만료된 접근 토큰 ──────────────────────────────────────

  it("만료된 접근 토큰으로 부르면 401 AUTH_TOKEN_EXPIRED, 위조·없는 토큰은 401 AUTH_TOKEN_INVALID", async () => {
    const user = await createUser();
    const expired = issueAccessToken(
      { userId: user.id, role: "CARE_WORKER" },
      { secret: SECRET, ttlMin: auth.access_token_ttl_min, now: () => new Date(Date.now() - (auth.access_token_ttl_min + 1) * 60_000) },
    );
    const res = await me(expired.token);
    expect(res.statusCode).toBe(401);
    expect(errorCode(res)).toBe("AUTH_TOKEN_EXPIRED");

    const forged = issueAccessToken({ userId: user.id, role: "CARE_WORKER" }, { secret: "other-secret", ttlMin: auth.access_token_ttl_min });
    expect(errorCode(await me(forged.token))).toBe("AUTH_TOKEN_INVALID");
    expect(errorCode(await app.inject({ method: "GET", url: "/api/v1/users/me" }))).toBe("AUTH_TOKEN_INVALID");
    expect(errorCode(await app.inject({ method: "GET", url: "/api/v1/users/me", headers: { authorization: "Basic abc" } }))).toBe("AUTH_TOKEN_INVALID");
  });

  // ── 완료 조건 3: 로그아웃, 쿠키 방식, 요청 위조 검사 ─────────────────────

  it("로그아웃한 뒤에는 그 갱신 토큰으로 새 토큰을 받을 수 없고, 응답은 204다", async () => {
    const user = await createUser();
    const { body } = await loginOk(user.loginId);
    expect((await refreshWithBody(body.data.refreshToken)).statusCode).toBe(200);

    const out = await app.inject({ method: "DELETE", url: "/api/v1/auth/sessions/current", headers: bearer(body.data.accessToken), payload: { refreshToken: body.data.refreshToken } });
    expect(out.statusCode).toBe(204);
    expect(out.body).toBe("");
    const after = await refreshWithBody(body.data.refreshToken);
    expect(after.statusCode).toBe(401);
    expect(errorCode(after)).toBe("AUTH_TOKEN_INVALID");
  });

  it("어느 갱신 토큰인지 알려 주지 않고 로그아웃하면 그 사용자의 갱신 토큰을 모두 폐기한다", async () => {
    const user = await createUser();
    const a = await loginOk(user.loginId);
    const b = await loginOk(user.loginId);
    const other = await loginOk((await createUser()).loginId);
    const out = await app.inject({ method: "DELETE", url: "/api/v1/auth/sessions/current", headers: bearer(a.body.data.accessToken) });
    expect(out.statusCode).toBe(204);
    expect((await refreshWithBody(a.body.data.refreshToken)).statusCode).toBe(401);
    expect((await refreshWithBody(b.body.data.refreshToken)).statusCode).toBe(401);
    expect((await refreshWithBody(other.body.data.refreshToken)).statusCode).toBe(200);
  });

  it("본문 방식 로그아웃은 갱신 토큰 하나만 폐기하고 다른 기기의 것은 남긴다", async () => {
    const user = await createUser();
    const a = await loginOk(user.loginId);
    const b = await loginOk(user.loginId);
    await app.inject({ method: "DELETE", url: "/api/v1/auth/sessions/current", headers: bearer(a.body.data.accessToken), payload: { refreshToken: a.body.data.refreshToken } });
    expect((await refreshWithBody(a.body.data.refreshToken)).statusCode).toBe(401);
    expect((await refreshWithBody(b.body.data.refreshToken)).statusCode).toBe(200);
  });

  it("COOKIE 방식 로그인은 갱신 토큰을 본문에 넣지 않고 HttpOnly 쿠키로만 준다", async () => {
    const user = await createUser();
    const { body, setCookie } = await loginOk(user.loginId, { tokenDelivery: "COOKIE" });
    expect(body.data.refreshToken).toBeNull();
    expect(JSON.stringify(body)).not.toContain(cookieOf(setCookie).split("=")[1]!);
    expect(setCookie).toMatch(/^refresh_token=[A-Za-z0-9_-]{43};/);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Path=/api/v1/auth");
    expect(setCookie).toContain("Secure");
    const expires = Number(/Max-Age=(\d+)/.exec(setCookie!)![1]);
    expect(within(expires * 1000, auth.refresh_token_ttl_day * DAY_MS, 15_000)).toBe(true);
  });

  it("BODY 방식 로그인은 쿠키를 내보내지 않는다", async () => {
    const { setCookie } = await loginOk((await createUser()).loginId, { tokenDelivery: "BODY" });
    expect(setCookie).toBeUndefined();
  });

  it("고정 헤더 없이 쿠키로 POST /auth/tokens를 부르면 401이고, Origin이 허용 목록에 없어도 401이다", async () => {
    const user = await createUser();
    const { setCookie } = await loginOk(user.loginId, { tokenDelivery: "COOKIE" });
    const cookie = cookieOf(setCookie);

    const noHeader = await app.inject({ method: "POST", url: "/api/v1/auth/tokens", headers: { cookie, origin: WEB_ORIGIN } });
    expect(noHeader.statusCode).toBe(401);
    expect(errorCode(noHeader)).toBe("AUTH_TOKEN_INVALID");

    const noOrigin = await app.inject({ method: "POST", url: "/api/v1/auth/tokens", headers: { cookie, "x-requested-with": "carenote-web" } });
    expect(noOrigin.statusCode).toBe(401);
    const badOrigin = await app.inject({ method: "POST", url: "/api/v1/auth/tokens", headers: { cookie, ...webHeaders, origin: "https://evil.example.test" } });
    expect(badOrigin.statusCode).toBe(401);
    expect(errorCode(badOrigin)).toBe("AUTH_TOKEN_INVALID");
  });

  it("헤더와 Origin이 맞는 쿠키 요청은 갱신되고, 새 갱신 토큰은 쿠키로만 준다", async () => {
    const user = await createUser();
    const { setCookie } = await loginOk(user.loginId, { tokenDelivery: "COOKIE" });
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/tokens", headers: { cookie: cookieOf(setCookie), ...webHeaders } });
    expect(res.statusCode).toBe(200);
    expect(TokenRefreshResponse.safeParse(res.json().data).success).toBe(true);
    expect(Object.keys(res.json().data).sort()).toEqual(["accessToken", "accessTokenExpiresAt", "refreshToken", "refreshTokenExpiresAt"]);
    expect(res.json().data.refreshToken).toBeNull();
    const next = cookieOf(res.headers["set-cookie"] as string);
    expect(next).toMatch(/^refresh_token=[A-Za-z0-9_-]{43}$/);
    expect(next).not.toBe(cookieOf(setCookie));
    expect(JSON.stringify(res.json())).not.toContain(next.split("=")[1]!);
  });

  it("쿠키 방식 로그아웃도 고정 헤더를 검사하고, 맞으면 갱신 토큰을 폐기하고 쿠키를 지운다", async () => {
    const user = await createUser();
    const { body, setCookie } = await loginOk(user.loginId, { tokenDelivery: "COOKIE" });
    const cookie = cookieOf(setCookie);
    const headers = { ...bearer(body.data.accessToken), cookie };

    const forged = await app.inject({ method: "DELETE", url: "/api/v1/auth/sessions/current", headers });
    expect(forged.statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/v1/auth/tokens", headers: { cookie, ...webHeaders } })).statusCode).toBe(200);

    const out = await app.inject({ method: "DELETE", url: "/api/v1/auth/sessions/current", headers: { ...headers, ...webHeaders } });
    expect(out.statusCode).toBe(204);
    expect(String(out.headers["set-cookie"])).toContain("Max-Age=0");
    expect((await app.inject({ method: "POST", url: "/api/v1/auth/tokens", headers: { cookie, ...webHeaders } })).statusCode).toBe(401);
  });

  it("갱신 토큰이 없거나 모르는 값이면 401 AUTH_TOKEN_INVALID", async () => {
    expect(errorCode(await app.inject({ method: "POST", url: "/api/v1/auth/tokens" }))).toBe("AUTH_TOKEN_INVALID");
    expect(errorCode(await app.inject({ method: "POST", url: "/api/v1/auth/tokens", payload: {} }))).toBe("AUTH_TOKEN_INVALID");
    expect(errorCode(await refreshWithBody("never-issued-token"))).toBe("AUTH_TOKEN_INVALID");
  });

  it("관리자 웹 로그인은 COOKIE만 받는다(BODY는 400)", async () => {
    const admin = await createUser({ role: "ADMIN" });
    const bad = await login(admin.loginId, { clientType: "ADMIN_WEB", tokenDelivery: "BODY" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("VALIDATION_FAILED");
    const noDelivery = await login(admin.loginId, { clientType: "ADMIN_WEB" });
    expect(noDelivery.status).toBe(400);
    const good = await login(admin.loginId, { clientType: "ADMIN_WEB", tokenDelivery: "COOKIE" });
    expect(good.status).toBe(200);
    expect(good.body.data.refreshToken).toBeNull();
  });

  // ── 완료 조건 4: 로그에 비밀번호·토큰 없음 ─────────────────────────────

  it("로그인·실패·갱신·로그아웃 요청이 로그에 비밀번호와 토큰 없이 남는다", async () => {
    logLines.length = 0;
    const wrong = `wrong-${randomBytes(6).toString("hex")}`;
    const user = await createUser();
    await login(user.loginId, { password: wrong });
    const { body, setCookie } = await loginOk(user.loginId, { tokenDelivery: "BODY" });
    const cookieLogin = await loginOk(user.loginId, { tokenDelivery: "COOKIE" });
    await refreshWithBody(body.data.refreshToken);
    await app.inject({ method: "DELETE", url: "/api/v1/auth/sessions/current", headers: bearer(body.data.accessToken), payload: { refreshToken: body.data.refreshToken } });

    expect(setCookie).toBeUndefined();
    const logs = logLines.join("\n");
    expect(logs).toContain("요청 처리");
    for (const secret of [PASSWORD, wrong, body.data.accessToken, body.data.refreshToken, cookieOf(cookieLogin.setCookie).split("=")[1]!, cookieLogin.body.data.accessToken]) {
      expect(logs).not.toContain(secret);
    }
  });

  // ── 완료 조건 5: 갱신 토큰 유효기간 ────────────────────────────────────

  it("담당자의 갱신 토큰을 쓰면 새 갱신 토큰의 유효기간이 다시 auth.refresh_token_ttl_day일로 잡힌다(로그인 시각에서 auth.session_max_day일 안)", async () => {
    const user = await createUser();
    const { body } = await loginOk(user.loginId);
    const token = body.data.refreshToken as string;
    expect(within((await refreshExpiry(token)).getTime(), Date.now() + Math.min(auth.refresh_token_ttl_day, auth.session_max_day) * DAY_MS)).toBe(true);

    // 만료가 가까워진 상태를 만들고 쓴다
    await db.update(refreshTokens).set({ expiresAt: new Date(Date.now() + DAY_MS) }).where(eq(refreshTokens.tokenHash, hashRefreshToken(token)));
    const res = await refreshWithBody(token);
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(typeof data.refreshToken).toBe("string");
    const expected = Date.now() + Math.min(auth.refresh_token_ttl_day, auth.session_max_day) * DAY_MS;
    expect(within(new Date(data.refreshTokenExpiresAt).getTime(), expected)).toBe(true);
    expect(within((await refreshExpiry(data.refreshToken)).getTime(), expected)).toBe(true);
    const rows = await db.select().from(refreshTokens).where(eq(refreshTokens.userId, user.id));
    expect(rows).toHaveLength(2);
    // 새 갱신 토큰으로 다시 갱신된다
    expect((await refreshWithBody(data.refreshToken)).statusCode).toBe(200);
  });

  it("관리자의 갱신 토큰은 auth.admin_refresh_token_ttl_day일로 잡힌다", async () => {
    const admin = await createUser({ role: "ADMIN" });
    const { setCookie } = await loginOk(admin.loginId, { clientType: "ADMIN_WEB", tokenDelivery: "COOKIE" });
    const [row] = await db.select().from(refreshTokens).where(eq(refreshTokens.userId, admin.id));
    expect(within(row!.expiresAt.getTime(), Date.now() + auth.admin_refresh_token_ttl_day * DAY_MS)).toBe(true);

    await db.update(refreshTokens).set({ expiresAt: new Date(Date.now() + DAY_MS) }).where(eq(refreshTokens.userId, admin.id));
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/tokens", headers: { cookie: cookieOf(setCookie), ...webHeaders } });
    expect(res.statusCode).toBe(200);
    expect(within(new Date(res.json().data.refreshTokenExpiresAt).getTime(), Date.now() + auth.admin_refresh_token_ttl_day * DAY_MS)).toBe(true);
  });

  it("만료된 갱신 토큰은 쓸 수 없고 유효기간을 되살리지도 않는다", async () => {
    const user = await createUser();
    const { body } = await loginOk(user.loginId);
    const past = new Date(Date.now() - 1000);
    await db.update(refreshTokens).set({ expiresAt: past }).where(eq(refreshTokens.userId, user.id));
    const res = await refreshWithBody(body.data.refreshToken);
    expect(res.statusCode).toBe(401);
    expect(errorCode(res)).toBe("AUTH_TOKEN_INVALID");
    expect((await refreshExpiry(body.data.refreshToken)).getTime()).toBe(past.getTime());
  });

  // ── #640 갱신 토큰 교체·재사용 폐기·최장 세션 (F-AUTH-04 3번, 부록 B 335번) ──────────

  /** 이 토큰의 행 */
  async function tokenRow(token: string) {
    const [row] = await db.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, hashRefreshToken(token)));
    if (!row) throw new Error("갱신 토큰 행이 없습니다");
    return row;
  }
  /** 이 세션 묶음의 행들 */
  const sessionRows = (sessionId: string) => db.select().from(refreshTokens).where(eq(refreshTokens.sessionId, sessionId));
  /** 바뀐 시각을 유예 시간보다 `extraSec`초 더 앞으로 옮깁니다(시간이 지난 상태를 만듦). */
  const ageRotation = (token: string, extraSec: number) =>
    db
      .update(refreshTokens)
      .set({ rotatedAt: new Date(Date.now() - (auth.refresh_reuse_grace_sec + extraSec) * 1000) })
      .where(eq(refreshTokens.tokenHash, hashRefreshToken(token)));
  async function rotateOk(token: string): Promise<string> {
    const res = await refreshWithBody(token);
    expect(res.statusCode).toBe(200);
    const next = res.json().data.refreshToken as string;
    expect(typeof next).toBe("string");
    return next;
  }

  it("갱신하면 새 갱신 토큰이 오고, 새 값은 직전 값의 세션 묶음과 로그인 시각을 이어받는다", async () => {
    const user = await createUser();
    const { body } = await loginOk(user.loginId);
    const first = body.data.refreshToken;
    const second = await rotateOk(first);
    expect(second).not.toBe(first);
    const [a, b] = [await tokenRow(first), await tokenRow(second)];
    expect(b.sessionId).toBe(a.sessionId);
    expect(b.sessionStartedAt.getTime()).toBe(a.sessionStartedAt.getTime());
    expect(a.rotatedAt).not.toBeNull();
    expect(a.revokedAt).toBeNull();
    expect(b.rotatedAt).toBeNull();
    expect(await rotateOk(second)).not.toBe(second);
  });

  it("직전 값은 유예 시간이 지나면 쓸 수 없다: 다시 오면 그 묶음의 토큰이 모두 폐기되고 401 AUTH_TOKEN_INVALID이다", async () => {
    const user = await createUser();
    const { body } = await loginOk(user.loginId);
    const first = body.data.refreshToken;
    const second = await rotateOk(first);
    await ageRotation(first, 1);

    const reused = await refreshWithBody(first);
    expect(reused.statusCode).toBe(401);
    expect(errorCode(reused)).toBe("AUTH_TOKEN_INVALID");
    const rows = await sessionRows((await tokenRow(first)).sessionId);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.revokedAt !== null)).toBe(true);
    // 새 값도 폐기됐다
    expect((await refreshWithBody(second)).statusCode).toBe(401);
  });

  it("직전 값보다 오래된 값이 와도 그 묶음 전부가 폐기된다", async () => {
    const user = await createUser();
    const { body } = await loginOk(user.loginId);
    const first = body.data.refreshToken;
    const second = await rotateOk(first);
    const third = await rotateOk(second);
    await ageRotation(first, 60);
    expect((await refreshWithBody(first)).statusCode).toBe(401);
    expect((await refreshWithBody(third)).statusCode).toBe(401);
    expect((await sessionRows((await tokenRow(first)).sessionId)).every((r) => r.revokedAt !== null)).toBe(true);
  });

  it("유예 시간 안에 직전 값이 다시 오면(응답 유실 뒤 재시도) 묶음을 폐기하지 않고, 새 접근 토큰만 주며 새 갱신 토큰은 만들지 않는다", async () => {
    const user = await createUser();
    const { body } = await loginOk(user.loginId);
    const first = body.data.refreshToken;
    const second = await rotateOk(first);

    const retry = await refreshWithBody(first);
    expect(retry.statusCode).toBe(200);
    const data = retry.json().data;
    expect(TokenRefreshResponse.safeParse(data).success).toBe(true);
    expect(data.refreshToken).toBeNull();
    expect(verifyAccessToken(data.accessToken, { secret: SECRET })).toMatchObject({ ok: true, claims: { userId: user.id } });
    expect(data.refreshTokenExpiresAt).toBe((await tokenRow(second)).expiresAt.toISOString());
    const rows = await sessionRows((await tokenRow(first)).sessionId);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.revokedAt === null)).toBe(true);
    expect(await rotateOk(second)).toBeTruthy();
  });

  it("쿠키 방식의 유예 시간 안 재시도는 쿠키를 내보내지 않는다(이긴 요청이 내보낸 새 쿠키가 남음)", async () => {
    const user = await createUser();
    const { setCookie } = await loginOk(user.loginId, { tokenDelivery: "COOKIE" });
    const call = () => app.inject({ method: "POST", url: "/api/v1/auth/tokens", headers: { cookie: cookieOf(setCookie), ...webHeaders } });
    const first = await call();
    expect(first.statusCode).toBe(200);
    expect(first.headers["set-cookie"]).toBeDefined();
    const retry = await call();
    expect(retry.statusCode).toBe(200);
    expect(retry.headers["set-cookie"]).toBeUndefined();
    expect(retry.json().data.refreshToken).toBeNull();
  });

  it("같은 토큰으로 동시에 두 번 갱신해도 교체는 한 번만 일어나고, 묶음이 폐기되지 않는다", async () => {
    const user = await createUser();
    const { body } = await loginOk(user.loginId);
    const first = body.data.refreshToken;
    const results = await Promise.all([refreshWithBody(first), refreshWithBody(first)]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
    const issued = results.map((r) => r.json().data.refreshToken as string | null).filter((t): t is string => t !== null);
    expect(issued).toHaveLength(1);
    const rows = await sessionRows((await tokenRow(first)).sessionId);
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.rotatedAt === null)).toHaveLength(1);
    expect(rows.every((r) => r.revokedAt === null)).toBe(true);
    expect(await rotateOk(issued[0]!)).toBeTruthy();
  });

  it("로그인한 지 auth.session_max_day일이 지나면 갱신해도 401이고, 갱신으로 그 시각을 넘겨 연장하지 않는다", async () => {
    const user = await createUser();
    const { body } = await loginOk(user.loginId);
    const token = body.data.refreshToken;
    // 로그인 시각을 하루만 남게 옮긴다: 새 토큰의 유효기간은 남은 하루를 넘지 않는다
    const startedAt = new Date(Date.now() - (auth.session_max_day - 1) * DAY_MS);
    await db.update(refreshTokens).set({ sessionStartedAt: startedAt }).where(eq(refreshTokens.tokenHash, hashRefreshToken(token)));
    const res = await refreshWithBody(token);
    expect(res.statusCode).toBe(200);
    const next = res.json().data.refreshToken as string;
    const cap = startedAt.getTime() + auth.session_max_day * DAY_MS;
    expect(within(new Date(res.json().data.refreshTokenExpiresAt).getTime(), cap, 1000)).toBe(true);
    expect(within((await refreshExpiry(next)).getTime(), cap, 1000)).toBe(true);

    // 최장 세션을 넘긴 상태(유효기간은 아직 남음)
    await db
      .update(refreshTokens)
      .set({ sessionStartedAt: new Date(Date.now() - auth.session_max_day * DAY_MS - 60_000), expiresAt: new Date(Date.now() + DAY_MS) })
      .where(eq(refreshTokens.tokenHash, hashRefreshToken(next)));
    const over = await refreshWithBody(next);
    expect(over.statusCode).toBe(401);
    expect(errorCode(over)).toBe("AUTH_TOKEN_INVALID");
  });

  it("로그아웃은 그 묶음만 폐기하고(바뀐 직전 값으로 불러도), 같은 사용자의 다른 기기 묶음은 남는다", async () => {
    const user = await createUser();
    const a = await loginOk(user.loginId);
    const b = await loginOk(user.loginId);
    const aNext = await rotateOk(a.body.data.refreshToken);
    const out = await app.inject({ method: "DELETE", url: "/api/v1/auth/sessions/current", headers: bearer(a.body.data.accessToken), payload: { refreshToken: aNext } });
    expect(out.statusCode).toBe(204);
    const aRows = await sessionRows((await tokenRow(aNext)).sessionId);
    expect(aRows).toHaveLength(2);
    expect(aRows.every((r) => r.revokedAt !== null)).toBe(true);
    expect((await refreshWithBody(aNext)).statusCode).toBe(401);
    expect(await rotateOk(b.body.data.refreshToken)).toBeTruthy();
  });

  it("다른 기기(다른 묶음)는 재사용 폐기의 영향을 받지 않는다", async () => {
    const user = await createUser();
    const a = await loginOk(user.loginId);
    const b = await loginOk(user.loginId);
    const first = a.body.data.refreshToken;
    await rotateOk(first);
    await ageRotation(first, 1);
    expect((await refreshWithBody(first)).statusCode).toBe(401);
    expect(await rotateOk(b.body.data.refreshToken)).toBeTruthy();
  });

  it("비밀번호 변경·정지 때 부르는 revokeUserRefreshTokens는 그 사용자의 모든 묶음을(바뀐 행까지) 폐기하고 다른 사용자는 그대로다", async () => {
    const user = await createUser();
    const other = await createUser();
    const a = await loginOk(user.loginId);
    const b = await loginOk(user.loginId);
    const o = await loginOk(other.loginId);
    const aNext = await rotateOk(a.body.data.refreshToken);
    await expect(revokeUserRefreshTokens(db, user.id)).resolves.toBe(3);
    for (const token of [a.body.data.refreshToken, aNext, b.body.data.refreshToken]) {
      expect((await refreshWithBody(token)).statusCode).toBe(401);
    }
    expect(await rotateOk(o.body.data.refreshToken)).toBeTruthy();
  });

  // ── 완료 조건 6: 로그인 잠금, 정지 ─────────────────────────────────────

  it("auth.login_fail_max_count번 연속 틀린 뒤 다음 로그인은 429 AUTH_LOGIN_LOCKED이고 details에 남은 시간(초)이 있다", async () => {
    const user = await createUser();
    for (let i = 0; i < auth.login_fail_max_count; i += 1) {
      const res = await login(user.loginId, { password: "wrong-password" });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("AUTH_INVALID_CREDENTIALS");
    }
    const locked = await login(user.loginId);
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe("AUTH_LOGIN_LOCKED");
    const retryAfterSec = locked.body.error.details.retryAfterSec as number;
    expect(Number.isInteger(retryAfterSec)).toBe(true);
    expect(retryAfterSec).toBeGreaterThan(0);
    expect(retryAfterSec).toBeLessThanOrEqual(auth.login_lock_min * 60);
    expect(retryAfterSec).toBeGreaterThan(auth.login_lock_min * 60 - 10);
    // 잠겨 있는 동안은 맞는 비밀번호도 거절하고, 틀린 비밀번호로도 잠금 시간이 늘지 않는다
    expect((await login(user.loginId, { password: "wrong-password" })).status).toBe(429);
  });

  it("잠금은 감사 로그(LOGIN_LOCKED)에 한 줄 남고, 비밀번호·이름이 들어가지 않는다", async () => {
    const user = await createUser();
    for (let i = 0; i < auth.login_fail_max_count; i += 1) {
      await login(user.loginId, { password: "wrong-password" });
    }
    await login(user.loginId);
    const rows = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "LOGIN_LOCKED"), eq(auditLogs.targetId, user.id)));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ targetType: "USER", actorType: "SYSTEM", actorId: null });
    expect(JSON.stringify(rows[0])).not.toContain("wrong-password");
    expect(JSON.stringify(rows[0])).not.toContain("가명담당자");
  });

  it("동시에 틀린 로그인이 와도 auth.login_fail_max_count개까지만 대조하고 나머지는 429이며, 잠금 감사 로그는 한 줄이다", async () => {
    const user = await createUser();
    const max = auth.login_fail_max_count;
    const results = await Promise.all(Array.from({ length: max * 2 }, () => login(user.loginId, { password: "wrong-password" })));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(max);
    expect(statuses.filter((s) => s === 429)).toHaveLength(max);
    for (const locked of results.filter((r) => r.status === 429)) {
      expect(locked.body.error.code).toBe("AUTH_LOGIN_LOCKED");
      expect(locked.body.error.details.retryAfterSec).toBeGreaterThan(0);
    }
    const [row] = await db.select({ count: users.failedLoginCount, lockedUntil: users.lockedUntil }).from(users).where(eq(users.id, user.id));
    expect(row!.count).toBe(max);
    expect(row!.lockedUntil).not.toBeNull();
    const audits = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "LOGIN_LOCKED"), eq(auditLogs.targetId, user.id)));
    expect(audits).toHaveLength(1);
  });

  it("잠금 직전에 틀린 비밀번호와 맞는 비밀번호가 함께 와도 대조는 한 번뿐이고, 나머지는 맞든 틀리든 429다", async () => {
    const user = await createUser();
    const max = auth.login_fail_max_count;
    await db.update(users).set({ failedLoginCount: max - 1 }).where(eq(users.id, user.id));
    const results = await Promise.all([
      ...Array.from({ length: max * 2 }, () => login(user.loginId, { password: "wrong-password" })),
      login(user.loginId),
    ]);
    const answered = results.filter((r) => r.status !== 429);
    expect(answered).toHaveLength(1);
    expect([200, 401]).toContain(answered[0]!.status);
    const [row] = await db.select({ count: users.failedLoginCount, lockedUntil: users.lockedUntil }).from(users).where(eq(users.id, user.id));
    if (answered[0]!.status === 200) {
      // 맞는 비밀번호가 대조됐으면 잠금이 풀린다
      expect(row).toEqual({ count: 0, lockedUntil: null });
    } else {
      expect(row!.count).toBe(max);
      expect(row!.lockedUntil).not.toBeNull();
    }
  });

  it("로그인에 성공하면 실패 횟수가 0으로 돌아가 다시 처음부터 센다", async () => {
    const user = await createUser();
    for (let i = 0; i < auth.login_fail_max_count - 1; i += 1) {
      await login(user.loginId, { password: "wrong-password" });
    }
    expect((await login(user.loginId)).status).toBe(200);
    const [row] = await db.select({ count: users.failedLoginCount }).from(users).where(eq(users.id, user.id));
    expect(row!.count).toBe(0);
    // 한 번 더 (max-1)번 틀려도 잠기지 않는다
    for (let i = 0; i < auth.login_fail_max_count - 1; i += 1) {
      await login(user.loginId, { password: "wrong-password" });
    }
    expect((await login(user.loginId)).status).toBe(200);
  });

  it("잠금 시간이 지나면 다시 로그인되고, 지난 뒤 첫 실패는 1번째로 센다", async () => {
    const user = await createUser();
    for (let i = 0; i < auth.login_fail_max_count; i += 1) {
      await login(user.loginId, { password: "wrong-password" });
    }
    expect((await login(user.loginId)).status).toBe(429);
    await db.update(users).set({ lockedUntil: new Date(Date.now() - 1000) }).where(eq(users.id, user.id));
    expect((await login(user.loginId, { password: "wrong-password" })).status).toBe(401);
    const [row] = await db.select({ count: users.failedLoginCount, lockedUntil: users.lockedUntil }).from(users).where(eq(users.id, user.id));
    expect(row!.count).toBe(1);
    expect(row!.lockedUntil).toBeNull();
    expect((await login(user.loginId)).status).toBe(200);
  });

  it("ID가 틀린 것과 비밀번호가 틀린 것은 같은 응답이다", async () => {
    const user = await createUser();
    const wrongPassword = await login(user.loginId, { password: "wrong-password" });
    const wrongId = await login(`nobody-${randomUUID()}@example.test`);
    expect(wrongPassword.status).toBe(401);
    expect(wrongId.status).toBe(401);
    expect(wrongId.body.error.code).toBe("AUTH_INVALID_CREDENTIALS");
    expect({ ...wrongId.body.error, traceId: null }).toEqual({ ...wrongPassword.body.error, traceId: null });
  });

  it("SUSPENDED 계정은 403 AUTH_ACCOUNT_NOT_ACTIVE이고, 비밀번호가 틀리면 상태를 알리지 않는다", async () => {
    const suspended = await createUser({ status: "SUSPENDED" });
    const res = await login(suspended.loginId);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("AUTH_ACCOUNT_NOT_ACTIVE");
    expect((await login(suspended.loginId, { password: "wrong-password" })).body.error.code).toBe("AUTH_INVALID_CREDENTIALS");
    const deleted = await createUser({ deletedAt: new Date() });
    expect((await login(deleted.loginId)).body.error.code).toBe("AUTH_INVALID_CREDENTIALS");
  });

  it("PENDING·REJECTED 계정은 로그인된다(대상자 API는 403)", async () => {
    for (const status of ["PENDING", "REJECTED"] as const) {
      const user = await createUser({ status });
      const res = await login(user.loginId);
      expect(res.status).toBe(200);
      expect(res.body.data.accountStatus).toBe(status);
    }
  });

  it("clientType: admin-web은 ADMIN만, care-app은 ADMIN을 거부한다(403 AUTH_ROLE_FORBIDDEN)", async () => {
    const admin = await createUser({ role: "ADMIN" });
    const worker = await createUser();
    const guardian = await createUser({ role: "GUARDIAN" });
    const adminOnApp = await login(admin.loginId, { clientType: "CARE_APP" });
    expect(adminOnApp.status).toBe(403);
    expect(adminOnApp.body.error.code).toBe("AUTH_ROLE_FORBIDDEN");
    for (const user of [worker, guardian]) {
      const res = await login(user.loginId, { clientType: "ADMIN_WEB", tokenDelivery: "COOKIE" });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("AUTH_ROLE_FORBIDDEN");
    }
    expect((await login(guardian.loginId, { clientType: "CARE_APP" })).status).toBe(200);
  });

  // ── 요청마다 계정 상태·역할 재확인 (S14) ───────────────────────────────

  it("접근 토큰이 유효해도 DB의 계정이 SUSPENDED이거나 삭제됐으면 403 AUTH_ACCOUNT_NOT_ACTIVE, 다음 요청부터다", async () => {
    const user = await createUser();
    const { body } = await loginOk(user.loginId);
    expect((await me(body.data.accessToken)).statusCode).toBe(200);
    await db.update(users).set({ status: "SUSPENDED" }).where(eq(users.id, user.id));
    const suspended = await me(body.data.accessToken);
    expect(suspended.statusCode).toBe(403);
    expect(errorCode(suspended)).toBe("AUTH_ACCOUNT_NOT_ACTIVE");

    await db.update(users).set({ status: "ACTIVE", deletedAt: new Date() }).where(eq(users.id, user.id));
    expect(errorCode(await me(body.data.accessToken))).toBe("AUTH_ACCOUNT_NOT_ACTIVE");
  });

  it("DB의 역할이 토큰의 role과 다르면 401 AUTH_TOKEN_INVALID", async () => {
    const user = await createUser();
    const { body } = await loginOk(user.loginId);
    await db.update(users).set({ role: "SOCIAL_WORKER" }).where(eq(users.id, user.id));
    const res = await me(body.data.accessToken);
    expect(res.statusCode).toBe(401);
    expect(errorCode(res)).toBe("AUTH_TOKEN_INVALID");
  });

  it("정지된 계정의 갱신은 403이고, revokeUserRefreshTokens로 폐기하면 갱신이 401이다", async () => {
    const user = await createUser();
    const a = await loginOk(user.loginId);
    const b = await loginOk(user.loginId);
    await db.update(users).set({ status: "SUSPENDED" }).where(eq(users.id, user.id));
    const res = await refreshWithBody(a.body.data.refreshToken);
    expect(res.statusCode).toBe(403);
    expect(errorCode(res)).toBe("AUTH_ACCOUNT_NOT_ACTIVE");

    await db.update(users).set({ status: "ACTIVE" }).where(eq(users.id, user.id));
    await expect(revokeUserRefreshTokens(db, user.id)).resolves.toBe(2);
    await expect(revokeUserRefreshTokens(db, user.id)).resolves.toBe(0);
    expect((await refreshWithBody(a.body.data.refreshToken)).statusCode).toBe(401);
    expect((await refreshWithBody(b.body.data.refreshToken)).statusCode).toBe(401);
  });

  it("승인 대기 계정은 GET /users/me·갱신·로그아웃을 할 수 있다(ACTIVE가 아니어도 되는 경로)", async () => {
    const user = await createUser({ status: "PENDING" });
    const { body } = await loginOk(user.loginId);
    const info = await me(body.data.accessToken);
    expect(info.statusCode).toBe(200);
    expect(info.json().data.status).toBe("PENDING");
    expect((await refreshWithBody(body.data.refreshToken)).statusCode).toBe(200);
    const out = await app.inject({ method: "DELETE", url: "/api/v1/auth/sessions/current", headers: bearer(body.data.accessToken), payload: { refreshToken: body.data.refreshToken } });
    expect(out.statusCode).toBe(204);
  });

  // ── 로그아웃의 푸시 토큰 ───────────────────────────────────────────────

  it("pushTokenId를 보내면 그 기기의 푸시 토큰을 폐기하고, 보내지 않거나 다른 사람의 것이면 건드리지 않는다", async () => {
    const user = await createUser();
    const other = await createUser();
    const insertPush = async (userId: string) => {
      const [row] = await db
        .insert(pushTokens)
        .values({ userId, fcmToken: `fcm-${randomUUID()}`, platform: "android", isNotificationEnabled: true, isEmergencyChannelEnabled: true })
        .returning({ id: pushTokens.id });
      return row!.id;
    };
    const mine = await insertPush(user.id);
    const mine2 = await insertPush(user.id);
    const theirs = await insertPush(other.id);
    const exists = async (id: string) => (await db.select({ id: pushTokens.id }).from(pushTokens).where(eq(pushTokens.id, id))).length === 1;

    const first = await loginOk(user.loginId);
    await app.inject({ method: "DELETE", url: "/api/v1/auth/sessions/current", headers: bearer(first.body.data.accessToken), payload: { refreshToken: first.body.data.refreshToken } });
    expect(await exists(mine)).toBe(true);

    const second = await loginOk(user.loginId);
    const out = await app.inject({
      method: "DELETE",
      url: "/api/v1/auth/sessions/current",
      headers: bearer(second.body.data.accessToken),
      payload: { refreshToken: second.body.data.refreshToken, pushTokenId: mine },
    });
    expect(out.statusCode).toBe(204);
    expect(await exists(mine)).toBe(false);
    expect(await exists(mine2)).toBe(true);

    const third = await loginOk(user.loginId);
    await app.inject({ method: "DELETE", url: "/api/v1/auth/sessions/current", headers: bearer(third.body.data.accessToken), payload: { pushTokenId: theirs } });
    expect(await exists(theirs)).toBe(true);

    const bad = await app.inject({ method: "DELETE", url: "/api/v1/auth/sessions/current", headers: bearer((await loginOk(user.loginId)).body.data.accessToken), payload: { pushTokenId: "not-a-uuid" } });
    expect(bad.statusCode).toBe(400);
  });

  it("로그아웃에는 접근 토큰이 필요하다", async () => {
    const res = await app.inject({ method: "DELETE", url: "/api/v1/auth/sessions/current" });
    expect(res.statusCode).toBe(401);
  });

  // ── GET /users/me ──────────────────────────────────────────────────────

  it("GET /users/me는 허용한 필드만 주고, 소속 기관 이름과 알림 배정 여부를 채운다", async () => {
    const worker = await createUser();
    const noAlert = await createUser();
    const guardian = await createUser({ role: "GUARDIAN" });
    const recipientId = await createRecipient();
    await db.insert(recipientAssignments).values([
      { recipientId, userId: worker.id, alertPriority: 1 },
      { recipientId, userId: noAlert.id, alertPriority: null },
    ]);

    const workerMe = (await me((await loginOk(worker.loginId)).body.data.accessToken)).json().data;
    expect(Object.keys(workerMe).sort()).toEqual(["agencyName", "hasAlertAssignment", "id", "mustChangePassword", "name", "rejectedReason", "role", "status"]);
    expect(Me.safeParse(workerMe).success).toBe(true);
    expect(workerMe).toEqual({
      id: worker.id,
      name: "가명담당자",
      role: "CARE_WORKER",
      status: "ACTIVE",
      agencyName: "테스트 기관",
      hasAlertAssignment: true,
      mustChangePassword: false,
      rejectedReason: null,
    });
    const noAlertMe = (await me((await loginOk(noAlert.loginId)).body.data.accessToken)).json().data;
    expect(noAlertMe.hasAlertAssignment).toBe(false);
    const guardianMe = (await me((await loginOk(guardian.loginId)).body.data.accessToken)).json().data;
    expect(guardianMe).toMatchObject({ role: "GUARDIAN", agencyName: null, hasAlertAssignment: false });
    const text = JSON.stringify([workerMe, noAlertMe, guardianMe]);
    for (const forbidden of ["loginId", "password", "phone", "email", "@example.test"]) {
      expect(text).not.toContain(forbidden);
    }
  });

  it("GET /users/me의 mustChangePassword는 새로 고침 뒤에도 DB의 현재 값이다", async () => {
    const user = await createUser({ mustChangePassword: true });
    const { body } = await loginOk(user.loginId);
    expect((await me(body.data.accessToken)).json().data.mustChangePassword).toBe(true);
    await db.update(users).set({ mustChangePassword: false }).where(eq(users.id, user.id));
    expect((await me(body.data.accessToken)).json().data.mustChangePassword).toBe(false);
  });

  // ── 완료 조건 7: 권한 검사 함수와 배정 확인 ────────────────────────────

  async function tokenFor(userId: string, role: Role) {
    return issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: auth.access_token_ttl_min }).token;
  }
  const getAs = (token: string, url: string) => guardApp.inject({ method: "GET", url, headers: bearer(token) });

  it("보호자 토큰은 담당자 전용 동작에서 403 AUTH_ROLE_FORBIDDEN이다", async () => {
    const guardian = await createUser({ role: "GUARDIAN" });
    const worker = await createUser();
    const res = await getAs(await tokenFor(guardian.id, "GUARDIAN"), "/worker-only");
    expect(res.statusCode).toBe(403);
    expect(errorCode(res)).toBe("AUTH_ROLE_FORBIDDEN");
    expect((await getAs(await tokenFor(worker.id, "CARE_WORKER"), "/worker-only")).statusCode).toBe(200);
  });

  it("배정되지 않은 대상자 ID는 403 RECIPIENT_NOT_ASSIGNED이고, 배정된 대상자는 통과한다", async () => {
    const worker = await createUser();
    const social = await createUser({ role: "SOCIAL_WORKER" });
    const assigned = await createRecipient();
    const unassigned = await createRecipient();
    await db.insert(recipientAssignments).values([
      { recipientId: assigned, userId: worker.id, alertPriority: 1 },
      { recipientId: assigned, userId: social.id, alertPriority: null },
    ]);
    const token = await tokenFor(worker.id, "CARE_WORKER");
    expect((await getAs(token, `/recipients/${assigned}`)).statusCode).toBe(200);
    const denied = await getAs(token, `/recipients/${unassigned}`);
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied)).toBe("RECIPIENT_NOT_ASSIGNED");
    // 없는 대상자·UUID가 아닌 값도 같은 응답이다
    expect(errorCode(await getAs(token, `/recipients/${randomUUID()}`))).toBe("RECIPIENT_NOT_ASSIGNED");
    expect(errorCode(await getAs(token, "/recipients/not-a-uuid"))).toBe("RECIPIENT_NOT_ASSIGNED");
    // 사회복지사도 배정되면 통과
    expect((await getAs(await tokenFor(social.id, "SOCIAL_WORKER"), `/recipients/${assigned}`)).statusCode).toBe(200);
    expect(errorCode(await getAs(await tokenFor(social.id, "SOCIAL_WORKER"), `/recipients/${unassigned}`))).toBe("RECIPIENT_NOT_ASSIGNED");
  });

  it("보호자는 연결 중인 대상자만, 연결을 끊으면 403이다", async () => {
    const guardian = await createUser({ role: "GUARDIAN" });
    const linked = await createRecipient();
    const unlinked = await createRecipient();
    const other = await createRecipient();
    await db.insert(guardians).values([
      { recipientId: linked, userId: guardian.id, relationship: "자녀", linkedAt: new Date() },
      { recipientId: unlinked, userId: guardian.id, relationship: "자녀", linkedAt: new Date(), unlinkedAt: new Date() },
    ]);
    const token = await tokenFor(guardian.id, "GUARDIAN");
    expect((await getAs(token, `/recipients/${linked}`)).statusCode).toBe(200);
    expect(errorCode(await getAs(token, `/recipients/${unlinked}`))).toBe("RECIPIENT_NOT_ASSIGNED");
    expect(errorCode(await getAs(token, `/recipients/${other}`))).toBe("RECIPIENT_NOT_ASSIGNED");
  });

  it("alertAssigneeOnly면 1·2차 배정자만 통과한다", async () => {
    const first = await createUser();
    const plain = await createUser();
    const recipientId = await createRecipient();
    await db.insert(recipientAssignments).values([
      { recipientId, userId: first.id, alertPriority: 1 },
      { recipientId, userId: plain.id, alertPriority: null },
    ]);
    expect((await getAs(await tokenFor(first.id, "CARE_WORKER"), `/recipients/${recipientId}/alert`)).statusCode).toBe(200);
    expect(errorCode(await getAs(await tokenFor(plain.id, "CARE_WORKER"), `/recipients/${recipientId}/alert`))).toBe("RECIPIENT_NOT_ASSIGNED");
  });

  it("ACTIVE가 아닌 계정은 표시 없는 경로에서 403이고, 표시가 있으면 통과한다. 정지·역할 변경은 가드도 바로 반영한다", async () => {
    const pending = await createUser({ status: "PENDING" });
    const token = await tokenFor(pending.id, "CARE_WORKER");
    expect(errorCode(await getAs(token, "/any-active"))).toBe("AUTH_ACCOUNT_NOT_ACTIVE");
    expect((await getAs(token, "/inactive-ok")).statusCode).toBe(200);

    const worker = await createUser();
    const workerToken = await tokenFor(worker.id, "CARE_WORKER");
    expect((await getAs(workerToken, "/worker-only")).statusCode).toBe(200);
    await db.update(users).set({ role: "GUARDIAN" }).where(eq(users.id, worker.id));
    expect(errorCode(await getAs(workerToken, "/worker-only"))).toBe("AUTH_TOKEN_INVALID");
  });

  // ── 만료 예정 목록 (할 일 9번) ─────────────────────────────────────────

  it("갱신 토큰 만료 auth.refresh_expiring_notice_day일 안인 활성 계정만 목록에 나온다", async () => {
    const notice = auth.refresh_expiring_notice_day;
    const soon = await createUser();
    const later = await createUser();
    const multiDevice = await createUser();
    const expired = await createUser();
    const revoked = await createUser();
    const suspended = await createUser({ status: "SUSPENDED" });
    const hash = (label: string) => hashRefreshToken(`${label}-${randomUUID()}`);
    const at = (days: number) => new Date(Date.now() + days * DAY_MS);
    await db.insert(refreshTokens).values([
      { userId: soon.id, tokenHash: hash("soon"), expiresAt: at(notice - 0.5) },
      { userId: later.id, tokenHash: hash("later"), expiresAt: at(notice + 1) },
      { userId: multiDevice.id, tokenHash: hash("md1"), expiresAt: at(notice - 0.5) },
      { userId: multiDevice.id, tokenHash: hash("md2"), expiresAt: at(notice + 5) },
      { userId: expired.id, tokenHash: hash("expired"), expiresAt: at(-1) },
      { userId: revoked.id, tokenHash: hash("revoked"), expiresAt: at(notice - 0.5), revokedAt: new Date() },
      { userId: suspended.id, tokenHash: hash("suspended"), expiresAt: at(notice - 0.5) },
    ]);
    const list = await findRefreshTokensExpiringSoon(db, config);
    const ids = list.map((row) => row.userId);
    expect(ids).toContain(soon.id);
    for (const excluded of [later, multiDevice, expired, revoked, suspended]) {
      expect(ids).not.toContain(excluded.id);
    }
    const row = list.find((entry) => entry.userId === soon.id)!;
    expect(row.role).toBe("CARE_WORKER");
    expect(row.expiresAt.getTime()).toBeLessThan(Date.now() + notice * DAY_MS);
  });
});
