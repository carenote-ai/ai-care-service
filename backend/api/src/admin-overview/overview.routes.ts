import { AdminOverviewQuery } from "@ai-care/contracts";
import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createAdminOverviewService, type AdminOverviewDeps } from "./overview.service.js";

// 관리자 개요 API (명세 02 F-ADM-01, 06장 2-6, 이슈 #191). 관리자만 부릅니다(그 밖의 역할은 403 `AUTH_ROLE_FORBIDDEN`). 읽기 전용입니다.

export type AdminOverviewRoutesDeps = AdminOverviewDeps & { jwtSecret: string };

export function adminOverviewRoutes(deps: AdminOverviewRoutesDeps) {
  const guard = createAccessGuard(deps);
  const service = createAdminOverviewService(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.get(
      "/admin/overview",
      {
        schema: {
          tags: ["admin"],
          summary: "관리자 개요 숫자(오늘의 사건, 기기, 가입 대기, 푸시 실패, 큐, 담당자, 일일 리포트 배치). 관리자만. 기본은 테스트 사건을 뺀 값, includeTest=true면 포함",
          querystring: AdminOverviewQuery,
        },
        preHandler: guard({ roles: ["ADMIN"] }),
      },
      async (request, reply) => {
        const data = await service.view(requireAuthUser(request).userId, request.query);
        reply.header("cache-control", "no-store");
        return ok(request.traceId, data);
      },
    );
  };
}
