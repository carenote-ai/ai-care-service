import { AuditLogListQuery } from "@ai-care/contracts";
import { okList } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import type { AuthDeps } from "../auth/auth.service.js";
import { listAuditLogs } from "./audit-logs.service.js";

// `GET /api/v1/audit-logs` (관리자, 명세 02 F-ADM-03, 06장 2-6, 이슈 #192). 내보내기·수정·삭제 경로는 두지 않습니다.

export function auditLogRoutes(deps: AuthDeps) {
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.get(
      "/audit-logs",
      {
        schema: {
          tags: ["audit-logs"],
          summary: "감사 로그 목록(관리자, 커서). 기간(from 이상 to 미만)·사용자(actorId)·동작(action) 필터, 시각 최신순",
          querystring: AuditLogListQuery,
        },
        preHandler: guard({ roles: ["ADMIN"] }),
      },
      async (request, reply) => {
        const { items, nextCursor } = await listAuditLogs(deps.db, requireAuthUser(request), request.query);
        reply.header("cache-control", "no-store");
        return okList(request.traceId, items, nextCursor);
      },
    );
  };
}
