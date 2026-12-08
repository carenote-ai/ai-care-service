import { ReportListQuery, Uuid } from "@ai-care/contracts";
import { ok, okList } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createReportsService, type ReportsDeps } from "./reports.service.js";

// 보고서 목록·상세·승인 API (명세 04 F-RPT-04·05, 06장 2, 이슈 #141 중간발표 범위). 역할은 라우터가, 배정 확인은 서비스 계층이 합니다.
// 목록·승인은 사회복지사만, 상세는 사회복지사·생활지원사입니다. 관리자·보호자 응답(허용 목록)은 이 범위가 아니라 403 `AUTH_ROLE_FORBIDDEN`입니다.

export type ReportRoutesDeps = ReportsDeps & { jwtSecret: string };

const params = z.object({ reportId: Uuid });
const SOCIAL_WORKER = ["SOCIAL_WORKER"] as const;
const STAFF = ["CARE_WORKER", "SOCIAL_WORKER"] as const;

export function reportRoutes(deps: ReportRoutesDeps) {
  const service = createReportsService(deps);
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.get(
      "/reports",
      {
        schema: {
          tags: ["reports"],
          summary: "보고서 목록(커서). 배정된 대상자의 보고서만. 이상 소견 건이 위, 그 안에서 최신순. 본문 없음",
          querystring: ReportListQuery,
        },
        preHandler: guard({ roles: SOCIAL_WORKER }),
      },
      async (request) => {
        const { items, nextCursor } = await service.list(requireAuthUser(request), request.query);
        return okList(request.traceId, items, nextCursor);
      },
    );

    app.get(
      "/reports/:reportId",
      {
        schema: { tags: ["reports"], summary: "보고서 상세(본문·이상 소견 사유·모델 이름). 배정된 사회복지사·생활지원사. 열람은 감사 로그에 남음", params },
        preHandler: guard({ roles: STAFF }),
      },
      async (request) => ok(request.traceId, await service.detail(requireAuthUser(request), request.params.reportId, request.traceId)),
    );

    app.post(
      "/reports/:reportId/approval",
      {
        schema: {
          tags: ["reports"],
          summary:
            "승인(배정된 사회복지사). 상태 변경·전달 작업(REPORT_DELIVER)·감사 로그가 한 트랜잭션. 검토 대기가 아니면 409. 사건 보고서는 결과 분류·미리 보기 확인이 있어야 함",
          params,
        },
        preHandler: guard({ roles: SOCIAL_WORKER }),
      },
      async (request) => ok(request.traceId, await service.approve(requireAuthUser(request), request.params.reportId, request.traceId)),
    );
  };
}
