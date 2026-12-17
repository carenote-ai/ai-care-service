import { OfflineViewLogRequest } from "@ai-care/contracts";
import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { createAccessGuard, requireAuthUser, type AccessGuardDeps } from "../auth/access.js";
import { createOfflineViewLogsService, type OfflineViewLogsDeps } from "./offline-view-logs.service.js";

// `POST /offline-view-logs` (명세 06장 2-2·F-OPS-07, 이슈 #123). 담당자(생활지원사·사회복지사)만 올립니다.

export type OfflineViewLogRoutesDeps = OfflineViewLogsDeps & AccessGuardDeps;

export function offlineViewLogRoutes(deps: OfflineViewLogRoutesDeps) {
  const service = createOfflineViewLogsService(deps);
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    app.post(
      "/offline-view-logs",
      {
        schema: {
          tags: ["offline-view-logs"],
          summary: "서버 없이 본 기록 올리기(1·2차 담당자). eventId로 중복을 막고 감사 로그에 '늦게 기록됨'으로 남김. 새 기록 201, 이미 있으면 200",
          body: OfflineViewLogRequest,
        },
        preHandler: guard({ roles: ["CARE_WORKER", "SOCIAL_WORKER"] }),
      },
      async (request, reply) => {
        const result = await service.record(requireAuthUser(request), request.body, request.traceId);
        reply.header("cache-control", "no-store");
        return reply.status(result.isDuplicate ? 200 : 201).send(ok(request.traceId, result));
      },
    );
  };
}
