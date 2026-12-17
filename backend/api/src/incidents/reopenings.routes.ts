import { Uuid } from "@ai-care/contracts";
import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createReopeningsService, type ReopeningsDeps } from "./reopenings.service.js";

// 오탐으로 끝낸 사건 다시 열기 API (명세 03 F-INC-09, 06장 표, 이슈 #179). 담당자(생활지원사·사회복지사) 역할만 부릅니다.
// 관리자·보호자는 403 `AUTH_ROLE_FORBIDDEN`이고, 1·2차 배정 확인은 서비스 계층이 합니다. 요청은 본문이 없고, 새 사건을 만들므로 201입니다.

export type ReopeningRoutesDeps = ReopeningsDeps & { jwtSecret: string };

const params = z.object({ incidentId: Uuid });
const STAFF = ["CARE_WORKER", "SOCIAL_WORKER"] as const;

export function reopeningRoutes(deps: ReopeningRoutesDeps) {
  const service = createReopeningsService(deps);
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.post(
      "/incidents/:incidentId/reopenings",
      {
        schema: {
          tags: ["incidents"],
          summary:
            "오탐으로 끝낸 사건 다시 열기(1·2차 담당자). 오탐 조치 뒤 incident.reopen_window_min 안에만 받고, 같은 감지 정보로 새 사건을 만들어 1차부터 다시 알림. 원래 사건은 DISMISSED 그대로",
          params,
        },
        preHandler: guard({ roles: STAFF }),
      },
      async (request, reply) => {
        const data = await service.reopen(requireAuthUser(request), request.params.incidentId, request.traceId);
        return reply.status(201).send(ok(request.traceId, data));
      },
    );
  };
}
