import { CursorQuery } from "@ai-care/contracts";
import { okList } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { createAccessGuard } from "../auth/access.js";
import { listAgencies } from "./agencies.service.js";

// `GET /api/v1/agencies` (명세 06장 2-2, F-RCP-01, 이슈 #86 할 일 6).
// - `Authorization` 헤더가 없으면 인증 없는 호출로 보고 ID와 이름만 줍니다(가입 화면 `CM-020`).
// - 헤더가 있으면 접근 가드로 토큰을 확인합니다(틀리거나 만료된 토큰은 401: 관리자 화면이 줄어든 목록을 조용히 받지 않도록).
//   승인 대기·반려 계정도 가입을 고쳐 낼 때 부르므로 막지 않습니다(`allowInactive`). `ACTIVE` 관리자만 전체 항목을 받습니다.
// 기관 등록·수정(`POST /agencies`, `PATCH /agencies/{agencyId}`)은 `P1` #173이 더합니다.

export interface AgencyRoutesDeps {
  db: NodePgDatabase<typeof schema>;
  jwtSecret: string;
}

export function agencyRoutes(deps: AgencyRoutesDeps) {
  const guard = createAccessGuard(deps)({ allowInactive: true });
  const optionalAuth = async (request: FastifyRequest): Promise<void> => {
    if (request.headers.authorization !== undefined) {
      await guard(request);
    }
  };

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.get(
      "/agencies",
      {
        schema: {
          tags: ["agencies"],
          summary: "기관 목록(커서). 인증 없이 부르면 ID와 이름만(가입 화면), 관리자 토큰이면 전체 항목",
          querystring: CursorQuery,
        },
        preHandler: optionalAuth,
      },
      async (request, reply) => {
        const user = request.authUser;
        const view = user?.role === "ADMIN" && user.status === "ACTIVE" ? "ADMIN" : "PUBLIC";
        const { items, nextCursor } = await listAgencies(deps.db, view, request.query);
        reply.header("cache-control", "no-store");
        return okList(request.traceId, items, nextCursor);
      },
    );
  };
}
