import { LoginRequest, LogoutRequest, TokenRefreshRequest } from "@ai-care/contracts";
import { appErrorOf, ok } from "@ai-care/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "./access.js";
import { assertWebRequest, buildClearRefreshCookie, buildRefreshCookie, parseCookies, REFRESH_COOKIE } from "./cookie.js";
import { createAuthService, type AuthDeps } from "./auth.service.js";

// `POST /api/v1/auth/sessions`, `POST /api/v1/auth/tokens`, `DELETE /api/v1/auth/sessions/current` (06장 2-1, 이슈 #82).
// 응답에 토큰이 있으므로 `Cache-Control: no-store`입니다. 요청·응답 본문은 로그에 남지 않습니다(공통 요청 로그는 본문을 찍지 않음).

/** 로그아웃 본문. 계약(`LogoutRequest`)에 `refreshToken`을 더한 것: 본문 방식(`BODY`)은 어느 갱신 토큰인지 알려 줄 길이 이것뿐입니다. 없으면 갱신 토큰을 모두 폐기합니다. */
const LogoutBody = LogoutRequest.extend({ refreshToken: z.string().min(1).nullish() });

export function authRoutes(deps: AuthDeps) {
  const service = createAuthService(deps);
  const guard = createAccessGuard(deps);

  /**
   * 갱신 토큰을 어디서 받았는지 가립니다. 본문에 있으면 본문, 없으면 쿠키입니다.
   * 쿠키로 받았을 때만 요청 위조 검사(고정 헤더와 `Origin`)를 합니다(G-107).
   */
  function readRefreshToken(request: FastifyRequest, bodyToken: string | null | undefined): { token: string | null; fromCookie: boolean } {
    if (bodyToken) {
      return { token: bodyToken, fromCookie: false };
    }
    const cookieToken = parseCookies(request.headers.cookie)[REFRESH_COOKIE];
    if (cookieToken) {
      assertWebRequest(request.headers, deps.webOrigins);
      return { token: cookieToken, fromCookie: true };
    }
    return { token: null, fromCookie: false };
  }

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    app.post(
      "/auth/sessions",
      {
        schema: {
          tags: ["auth"],
          summary: "로그인. 접근 토큰과 갱신 토큰(`tokenDelivery`가 `COOKIE`면 쿠키로만)을 받음",
          body: LoginRequest,
        },
      },
      async (request, reply) => {
        const result = await service.login(request.body, request.traceId);
        reply.header("cache-control", "no-store");
        if (result.cookie) {
          reply.header("set-cookie", buildRefreshCookie(result.cookie.token, result.cookie.expiresAt, { secure: deps.secureCookie }));
        }
        return reply.status(200).send(ok(request.traceId, result.data));
      },
    );

    app.post(
      "/auth/tokens",
      {
        schema: {
          tags: ["auth"],
          summary: "접근 토큰 갱신. 갱신할 때마다 갱신 토큰을 새 값으로 바꿈(본문으로 부르면 `refreshToken`, 쿠키로 부르면 쿠키)",
          body: TokenRefreshRequest.nullish(),
        },
      },
      async (request, reply) => {
        const { token, fromCookie } = readRefreshToken(request, request.body?.refreshToken);
        if (token === null) {
          throw appErrorOf("AUTH_TOKEN_INVALID");
        }
        const result = await service.refresh(token, { fromCookie, traceId: request.traceId });
        reply.header("cache-control", "no-store");
        if (result.cookie) {
          reply.header("set-cookie", buildRefreshCookie(result.cookie.token, result.cookie.expiresAt, { secure: deps.secureCookie }));
        }
        return reply.status(200).send(ok(request.traceId, result.data));
      },
    );

    app.delete(
      "/auth/sessions/current",
      {
        schema: {
          tags: ["auth"],
          summary: "로그아웃. 갱신 토큰과 `pushTokenId`의 푸시 토큰을 폐기",
          body: LogoutBody.nullish(),
        },
        // `PENDING`·`REJECTED` 계정도 로그아웃할 수 있습니다.
        preHandler: guard({ allowInactive: true }),
      },
      async (request, reply) => {
        const user = requireAuthUser(request);
        const { token, fromCookie } = readRefreshToken(request, request.body?.refreshToken);
        await service.logout({ userId: user.userId, refreshToken: token, pushTokenId: request.body?.pushTokenId ?? null });
        reply.header("cache-control", "no-store");
        if (fromCookie) {
          reply.header("set-cookie", buildClearRefreshCookie({ secure: deps.secureCookie }));
        }
        return reply.status(204).send();
      },
    );
  };
}
