import { ReportBulkApprovalRequest, ReportEditRequest, ReportListQuery, ReportPreviewQuery, Uuid } from "@ai-care/contracts";
import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createReportsService, type ReportsDeps } from "./reports.service.js";

// 보고서 검토·승인 API (명세 04 F-RPT-04·05, 06장 2, 이슈 #141). 역할은 라우터가, 배정 확인은 서비스 계층이 합니다.
// 수정·수정 내역·미리 보기·승인은 사회복지사만, 상세는 사회복지사·생활지원사·관리자, 목록은 사회복지사·관리자입니다. 관리자는 허용 목록 응답입니다.
// 보호자 전달본 열람은 #145입니다.

export type ReportRoutesDeps = ReportsDeps & { jwtSecret: string };

const params = z.object({ reportId: Uuid });
const SOCIAL_WORKER = ["SOCIAL_WORKER"] as const;
const LIST_ROLES = ["SOCIAL_WORKER", "ADMIN"] as const;
const DETAIL_ROLES = ["CARE_WORKER", "SOCIAL_WORKER", "ADMIN"] as const;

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
          summary: "보고서 목록(커서). 배정된 대상자(관리자는 기관)의 보고서. 이상 소견 건이 위, 그 안에서 최신순. 생성 중은 meta.generatingCount",
          querystring: ReportListQuery,
        },
        preHandler: guard({ roles: LIST_ROLES }),
      },
      async (request) => {
        const { items, nextCursor, generatingCount } = await service.list(requireAuthUser(request), request.query, request.traceId);
        return { data: items, meta: { nextCursor, generatingCount, traceId: request.traceId } };
      },
    );

    app.get(
      "/reports/:reportId",
      {
        schema: { tags: ["reports"], summary: "보고서 상세(본문·근거). 배정된 담당자. 관리자는 민감 항목을 뺀 응답. 열람은 감사 로그에 남음", params },
        preHandler: guard({ roles: DETAIL_ROLES }),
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

    app.patch(
      "/reports/:reportId",
      {
        schema: { tags: ["reports"], summary: "본문 수정(배정된 사회복지사, 검토 대기, 버전 확인)", params, body: ReportEditRequest },
        preHandler: guard({ roles: SOCIAL_WORKER }),
      },
      async (request) => ok(request.traceId, await service.edit(requireAuthUser(request), request.params.reportId, request.body, request.traceId)),
    );

    app.get(
      "/reports/:reportId/revisions",
      { schema: { tags: ["reports"], summary: "판과 수정 내역", params }, preHandler: guard({ roles: SOCIAL_WORKER }) },
      async (request) => ok(request.traceId, await service.revisions(requireAuthUser(request), request.params.reportId, request.traceId)),
    );

    app.get(
      "/reports/:reportId/previews",
      {
        schema: { tags: ["reports"], summary: "전달본 미리 보기(audience=AGENCY|GUARDIAN)와 받는 곳", params, querystring: ReportPreviewQuery },
        preHandler: guard({ roles: SOCIAL_WORKER }),
      },
      async (request) =>
        ok(request.traceId, await service.preview(requireAuthUser(request), request.params.reportId, request.query.audience, request.traceId)),
    );

    app.post(
      "/report-approvals",
      {
        schema: { tags: ["reports"], summary: "일일 리포트 일괄 승인(건별 결과)", body: ReportBulkApprovalRequest },
        preHandler: guard({ roles: SOCIAL_WORKER }),
      },
      async (request) => ok(request.traceId, await service.approveBulk(requireAuthUser(request), request.body.reportIds, request.traceId)),
    );
  };
}
