import { PushTokenRegisterRequest } from "@ai-care/contracts";
import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { createAccessGuard, requireAuthUser, type AccessGuardDeps } from "../auth/access.js";
import { registerPushToken } from "./push-tokens.service.js";

// `POST /api/v1/push-tokens` (명세 06장 2, F-AUTH-06, 이슈 #97 중간발표 범위).
// 승인 대기(`PENDING`) 계정도 등록할 수 있습니다(승인 푸시용, `allowInactive`). 담당자·보호자만 부릅니다.
// `PATCH`·`DELETE`는 중간발표 뒤입니다.

export type PushTokenRoutesDeps = AccessGuardDeps;

const REGISTRANTS = ["CARE_WORKER", "SOCIAL_WORKER", "GUARDIAN"] as const;

export function pushTokenRoutes(deps: PushTokenRoutesDeps) {
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.post(
      "/push-tokens",
      {
        schema: {
          tags: ["push-tokens"],
          summary: "푸시(FCM) 토큰 등록. 같은 토큰이 있으면 그 행을 지금 사용자와 설정으로 덮어씀. 승인 대기 계정도 허용",
          body: PushTokenRegisterRequest,
        },
        preHandler: guard({ roles: REGISTRANTS, allowInactive: true }),
      },
      async (request, reply) => {
        const data = await registerPushToken(deps.db, requireAuthUser(request).userId, request.body);
        return reply.status(201).send(ok(request.traceId, data));
      },
    );
  };
}
