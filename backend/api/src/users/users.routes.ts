import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import type { AuthDeps } from "../auth/auth.service.js";
import { getMe } from "./users.service.js";

// `GET /api/v1/users/me` (06장 2-1). 승인 대기·반려 계정도 부를 수 있어야 앱이 `CM-030`을 열 수 있습니다(`allowInactive`).

export function userRoutes(deps: AuthDeps) {
  const guard = createAccessGuard(deps);

  return async function register(app: FastifyInstance): Promise<void> {
    app.get(
      "/users/me",
      {
        schema: { tags: ["users"], summary: "내 정보(역할, 상태, 소속 기관 이름, 알림 배정 여부, 임시 비밀번호 여부)" },
        preHandler: guard({ allowInactive: true }),
      },
      async (request, reply) => {
        const me = await getMe(deps.db, requireAuthUser(request).userId);
        reply.header("cache-control", "no-store");
        return ok(request.traceId, me);
      },
    );
  };
}
