import { ReapplicationRequest, SignupRequest, UserAccountActionRequest, UserApprovalRequest, Uuid } from "@ai-care/contracts";
import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createGuardianSignupService } from "../guardians/guardian-signup.service.js";
import { createAccountService } from "./account.service.js";
import { createSignupRateLimit, type SignupRateLimitDeps } from "./signup-rate-limit.js";
import { createSignupService, type SignupDeps } from "./signup.service.js";

// 담당자 가입 신청·승인·반려·재신청 (명세 02 F-AUTH-01·02, 06장 2-1, 이슈 #86)과 보호자 초대 코드 가입(F-AUTH-03, 이슈 #119).
// - `POST /api/v1/users`: 인증 없음. 201. 본문의 `role`이 `GUARDIAN`이면 초대 코드 가입(바로 `ACTIVE`), 담당자 역할이면 가입 신청(`PENDING`).
// - `POST /api/v1/users/{userId}/approval`: 관리자만. 200.
// - `POST /api/v1/users/me/reapplication`: 로그인한 본인(승인 대기·반려 계정도 부를 수 있는 경로, `allowInactive`). 200.
// `GET /users`·`GET /users/me`는 `users.routes.ts`(#82·#90)에 있습니다.

/** `rateLimit`: 가입 요청 횟수 제한(#641). `perMin`은 config `auth.signup_rate_per_min`, `redisTimeoutSec`는 `auth.signup_rate_redis_timeout_sec`. */
export type SignupRoutesDeps = SignupDeps & { jwtSecret: string; rateLimit: Omit<SignupRateLimitDeps, "logger"> };

const params = z.object({ userId: Uuid });
const STAFF = ["CARE_WORKER", "SOCIAL_WORKER"] as const;

export function signupRoutes(deps: SignupRoutesDeps) {
  const service = createSignupService(deps);
  const account = createAccountService(deps);
  const guardianSignup = createGuardianSignupService(deps);
  const guard = createAccessGuard(deps);
  const checkSignupRate = createSignupRateLimit({ ...deps.rateLimit, logger: deps.logger });

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.post(
      "/users",
      {
        schema: {
          tags: ["users"],
          summary:
            "가입(인증 없음). 담당자는 신청만 하고 계정은 PENDING. 보호자(GUARDIAN)는 초대 코드가 있어야 하고 바로 ACTIVE(쓴 코드 409 REGISTRATION_CODE_USED, 만료·취소·없는 코드 409 REGISTRATION_CODE_EXPIRED). ADMIN은 400, 있는 로그인 ID는 409 USER_LOGIN_ID_TAKEN. 같은 IP에서 1분에 auth.signup_rate_per_min번을 넘으면 429 AUTH_LOGIN_LOCKED(details.retryAfterSec)",
          body: SignupRequest,
        },
        // 본문 검사보다 먼저 세어, 틀린 본문을 여러 번 보내는 것도 횟수에 넣습니다(#641).
        onRequest: async (request) => checkSignupRate(request.ip),
      },
      async (request, reply) => {
        const { body, traceId } = request;
        const data = body.role === "GUARDIAN" ? await guardianSignup.signup(body, traceId) : await service.signup(body, traceId);
        reply.code(201);
        return ok(request.traceId, data);
      },
    );

    app.post(
      "/users/:userId/approval",
      {
        schema: {
          tags: ["users"],
          summary:
            "가입 승인(역할 확정, ACTIVE)·반려(사유, REJECTED). 관리자만. 상태 변경·감사 로그·승인 알림(ACCOUNT_APPROVED)이 한 트랜잭션. PENDING이 아니면 409 USER_STATUS_CONFLICT",
          params,
          body: UserApprovalRequest,
        },
        onRequest: guard({ roles: ["ADMIN"] }),
      },
      async (request) =>
        ok(request.traceId, await service.decide(requireAuthUser(request), request.params.userId, request.body, request.traceId)),
    );

    // `PATCH /users/{userId}`(관리자): 임시 비밀번호 초기화·정지·해제(F-AUTH-09, #163). 임시 비밀번호는 이 응답에만 한 번 실립니다.
    app.patch(
      "/users/:userId",
      {
        schema: {
          tags: ["users"],
          summary:
            "관리자의 계정 관리: 임시 비밀번호 초기화(응답에 한 번만), 정지·해제. 상태 변경·갱신 토큰 폐기·감사 로그가 한 트랜잭션. 1·2차 배정 계정 정지는 409 USER_HAS_ALERT_ASSIGNMENT",
          params,
          body: UserAccountActionRequest,
        },
        onRequest: guard({ roles: ["ADMIN"] }),
      },
      async (request, reply) => {
        const data = await account.act(requireAuthUser(request).userId, request.params.userId, request.body, request.traceId);
        // 임시 비밀번호가 담길 수 있어 어디에도 저장하지 않게 합니다.
        reply.header("cache-control", "no-store");
        return ok(request.traceId, data);
      },
    );

    app.post(
      "/users/me/reapplication",
      {
        schema: {
          tags: ["users"],
          summary: "반려된 가입을 고친 값으로 다시 신청(PENDING으로 돌아감). 반려된 계정이 아니면 409 USER_STATUS_CONFLICT",
          body: ReapplicationRequest,
        },
        onRequest: guard({ roles: STAFF, allowInactive: true }),
      },
      async (request) => ok(request.traceId, await service.reapply(requireAuthUser(request), request.body, request.traceId)),
    );
  };
}
