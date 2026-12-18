import { TestAnalysisRequest } from "@ai-care/contracts";
import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createTestAnalysisService, type TestAnalysisDeps } from "./test-analyses.service.js";

// 검증용 영상 분석 API (명세 03 F-DET-09, 06장 3-13, 이슈 #195). 관리자만 부릅니다. 원본 영상은 받지 않고 좌표만 받습니다.

/** 좌표 3000프레임(관절 33개 × 4값)이 들어가는 본문의 크기 상한. 기본 상한(1MB)으로는 모자랍니다. */
const TEST_ANALYSIS_BODY_LIMIT = 16 * 1024 * 1024;

export type TestAnalysisRoutesDeps = TestAnalysisDeps & { jwtSecret: string };

export function testAnalysisRoutes(deps: TestAnalysisRoutesDeps) {
  const guard = createAccessGuard(deps);
  const service = createTestAnalysisService(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.post(
      "/test-analyses",
      {
        bodyLimit: TEST_ANALYSIS_BODY_LIMIT,
        schema: {
          tags: ["test-analyses"],
          summary: "검증용 좌표 판정. 관리자만. 브라우저가 뽑은 좌표와 정답을 보내면 서버의 지금 감지 설정으로 판정해 결과·점수·정탐/오탐을 돌려줌. 저장하지 않고 사건·알림을 만들지 않음",
          body: TestAnalysisRequest,
        },
        preHandler: guard({ roles: ["ADMIN"] }),
      },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        return ok(request.traceId, await service.analyze(requireAuthUser(request), request.body));
      },
    );
  };
}
