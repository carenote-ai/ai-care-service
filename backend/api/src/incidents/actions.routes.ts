import { ActionRequest, Uuid } from "@ai-care/contracts";
import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createActionsService, type ActionsDeps } from "./actions.service.js";

// 조치 기록 API (명세 03 F-INC-03, 06장 3-2, 이슈 #108). 담당자(생활지원사·사회복지사) 역할만 부릅니다.
// 관리자·보호자는 403 `AUTH_ROLE_FORBIDDEN`이고, 1·2차 배정 확인은 서비스 계층이 합니다.

export type ActionRoutesDeps = ActionsDeps & { jwtSecret: string };

const params = z.object({ incidentId: Uuid });
const STAFF = ["CARE_WORKER", "SOCIAL_WORKER"] as const;

export function actionRoutes(deps: ActionRoutesDeps) {
  const service = createActionsService(deps);
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.post(
      "/incidents/:incidentId/actions",
      {
        schema: {
          tags: ["incidents"],
          summary:
            "조치 기록(1·2차 담당자). 오탐·현장 대응은 종료 수단 필수. 같은 요청 ID는 처음 결과를 돌려줌. 이미 끝난 사건은 409(119 신고 우선순위 예외 둘). 저장되면 체인이 멈춤",
          params,
          body: ActionRequest,
        },
        preHandler: guard({ roles: STAFF }),
      },
      async (request) => ok(request.traceId, await service.record(requireAuthUser(request), request.params.incidentId, request.body, request.traceId)),
    );
  };
}
