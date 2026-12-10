import { MockFallRequest } from "@ai-care/contracts";
import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createMockFallService, type MockFallDeps } from "./mock-falls.service.js";
import { MOCK_FALL_ROLES } from "./mock-falls.security.js";

// 관리자 모의 낙상 API (명세 02 F-ADM-05, 06장 2-6·3-11, 이슈 #415). 관리자만 부릅니다(권한 범위는 보안 확인 전, `mock-falls.security.ts`).
// 역할에서 막힌 요청(403 `AUTH_ROLE_FORBIDDEN`)은 감사 로그에 남기지 않습니다(F-ADM-05 9번).

export type MockFallRoutesDeps = MockFallDeps & { jwtSecret: string };

export function mockFallRoutes(deps: MockFallRoutesDeps) {
  const service = createMockFallService(deps);
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.get(
      "/mock-fall-targets",
      {
        schema: { tags: ["mock-falls"], summary: "모의 낙상 스위치 상태와 고를 수 있는 시뮬레이터 기기. 꺼져 있으면 enabled false와 빈 목록" },
        preHandler: guard({ roles: MOCK_FALL_ROLES }),
      },
      async (request) => ok(request.traceId, await service.targets()),
    );

    app.post(
      "/mock-falls",
      {
        schema: {
          tags: ["mock-falls"],
          summary:
            "모의 낙상 보내기. 시뮬레이터 기기의 낙상 이벤트를 서버가 만들어 실제 낙상과 같은 처리에 넣음(실제 알림·모의 119가 나감). 403 MOCK_FALL_DISABLED, 409 MOCK_FALL_DEVICE_NOT_ALLOWED·MOCK_FALL_INCIDENT_IN_PROGRESS",
          body: MockFallRequest,
        },
        preHandler: guard({ roles: MOCK_FALL_ROLES }),
      },
      async (request, reply) => {
        const created = await service.trigger(requireAuthUser(request), request.body, request.traceId);
        return reply.status(201).send(ok(request.traceId, created));
      },
    );
  };
}
