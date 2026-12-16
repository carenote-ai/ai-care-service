import { ReapplicationRequest, SignupRequest, UserApprovalRequest, Uuid } from "@ai-care/contracts";
import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createGuardianSignupService } from "../guardians/guardian-signup.service.js";
import { createSignupService, type SignupDeps } from "./signup.service.js";

// 담당자 가입 신청·승인·반려·재신청 (명세 02 F-AUTH-01·02, 06장 2-1, 이슈 #86)과 보호자 초대 코드 가입(F-AUTH-03, 이슈 #119).
// - `POST /api/v1/users`: 인증 없음. 201. 본문의 `role`이 `GUARDIAN`이면 초대 코드 가입(바로 `ACTIVE`), 담당자 역할이면 가입 신청(`PENDING`).
// - `POST /api/v1/users/{userId}/approval`: 관리자만. 200.
// - `POST /api/v1/users/me/reapplication`: 로그인한 본인(승인 대기·반려 계정도 부를 수 있는 경로, `allowInactive`). 200.
// `GET /users`·`GET /users/me`는 `users.routes.ts`(#82·#90)에 있습니다.

export type SignupRoutesDeps = SignupDeps & { jwtSecret: string };

const params = z.object({ userId: Uuid });
const STAFF = ["CARE_WORKER", "SOCIAL_WORKER"] as const;

export function signupRoutes(deps: SignupRoutesDeps) {
  const service = createSignupService(deps);
  const guardianSignup = createGuardianSignupService(deps);
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.post(
      "/users",
      {
        schema: {
          tags: ["users"],
          summary:
            "가입(인증 없음). 담당자는 신청만 하고 계정은 PENDING. 보호자(GUARDIAN)는 초대 코드가 있어야 하고 바로 ACTIVE(쓴 코드 409 REGISTRATION_CODE_USED, 만료·취소·없는 코드 409 REGISTRATION_CODE_EXPIRED). ADMIN은 400, 있는 로그인 ID는 409 USER_LOGIN_ID_TAKEN",
          body: SignupRequest,
        },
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
        preHandler: guard({ roles: ["ADMIN"] }),
      },
      async (request) =>
        ok(request.traceId, await service.decide(requireAuthUser(request), request.params.userId, request.body, request.traceId)),
    );

    app.post(
      "/users/me/reapplication",
      {
        schema: {
          tags: ["users"],
          summary: "반려된 가입을 고친 값으로 다시 신청(PENDING으로 돌아감). 반려된 계정이 아니면 409 USER_STATUS_CONFLICT",
          body: ReapplicationRequest,
        },
        preHandler: guard({ roles: STAFF, allowInactive: true }),
      },
      async (request) => ok(request.traceId, await service.reapply(requireAuthUser(request), request.body, request.traceId)),
    );
  };
}
