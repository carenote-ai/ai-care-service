import { UserListQuery } from "@ai-care/contracts";
import { ok, okList } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import type { AuthDeps } from "../auth/auth.service.js";
import { getHomeSummary } from "./summary.service.js";
import { getMe, listUsers } from "./users.service.js";

// `GET /api/v1/users/me` (06장 2-1). 승인 대기·반려 계정도 부를 수 있어야 앱이 `CM-030`을 열 수 있습니다(`allowInactive`).
// `GET /api/v1/users/me/summary` (06장 8-5): 홈 화면용 건수(이슈 #289).
// `GET /api/v1/users` (관리자): 담당자 배정 화면이 후보를 고릅니다(#90).

export function userRoutes(deps: AuthDeps) {
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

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

    app.get(
      "/users/me/summary",
      {
        schema: { tags: ["users"], summary: "홈 요약 건수(진행 중 사건, 보완 요청, 추출 확인 대기, 검토 대기 보고서, 읽지 않은 알림, 푸시 수신 가능). 내게 배정된 대상자만 셈" },
        preHandler: guard(),
      },
      async (request, reply) => {
        const summary = await getHomeSummary(deps.db, requireAuthUser(request));
        reply.header("cache-control", "no-store");
        return ok(request.traceId, summary);
      },
    );

    app.get(
      "/users",
      {
        schema: { tags: ["users"], summary: "사용자 목록(관리자). 담당자 배정 화면의 후보는 status=ACTIVE", querystring: UserListQuery },
        preHandler: guard({ roles: ["ADMIN"] }),
      },
      async (request, reply) => {
        const { items, nextCursor } = await listUsers(deps.db, requireAuthUser(request).userId, request.query);
        reply.header("cache-control", "no-store");
        return okList(request.traceId, items, nextCursor);
      },
    );
  };
}
