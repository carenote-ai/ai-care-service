import { Uuid } from "@ai-care/contracts";
import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createConfirmationService, type ConfirmationDeps } from "./confirmation.service.js";

export type ConfirmationRoutesDeps = ConfirmationDeps & { jwtSecret: string };

const params = z.object({ visitLogId: Uuid });

export function confirmationRoutes(deps: ConfirmationRoutesDeps) {
  const service = createConfirmationService(deps);
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.post(
      "/visit-logs/:visitLogId/confirmation",
      {
        schema: {
          tags: ["visit-logs"],
          summary: "추출 결과 확인 완료(올린 생활지원사 본인). 필수 항목이 비면 400(필드별 사유), 이미 확정·취소됐으면 409. 통과하면 DRAFT → CONFIRMED",
          params,
        },
        preHandler: guard({ roles: ["CARE_WORKER"] }),
      },
      async (request, reply) => {
        const confirmed = await service.confirm(requireAuthUser(request), request.params.visitLogId, request.traceId);
        reply.header("cache-control", "no-store");
        return ok(request.traceId, confirmed);
      },
    );
  };
}
