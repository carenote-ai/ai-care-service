import { ReportBulkApprovalRequest, ReportEditRequest, ReportListQuery, ReportRegenerationRequest, ReportRejectionRequest, ReportPreviewQuery, SensitiveViewRequest, Uuid } from "@ai-care/contracts";
import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createReportDeliveriesService, type ReportDeliveryDeps } from "./deliveries.service.js";
import { createGuardianReportsService } from "./guardian-reports.service.js";
import { createReportsService, type ReportsDeps } from "./reports.service.js";

// 보고서 검토·승인 API (명세 04 F-RPT-04·05, 06장 2, 이슈 #141). 역할은 라우터가, 배정 확인은 서비스 계층이 합니다.
// 수정·수정 내역·미리 보기·승인은 사회복지사만, 상세는 사회복지사·생활지원사·관리자, 목록은 사회복지사·관리자입니다. 관리자는 허용 목록 응답입니다.
// 목록·상세의 보호자 토큰은 전달받은 보호자용 전달본만 받습니다(#145, `guardian-reports.service.ts`).

export type ReportRoutesDeps = ReportsDeps & {
  jwtSecret: string;
  /** 있으면 전달 현황·재전송·첨부 API를 엽니다(#143). */
  delivery?: ReportDeliveryDeps;
};

const params = z.object({ reportId: Uuid });
const SOCIAL_WORKER = ["SOCIAL_WORKER"] as const;
const ADMIN = ["ADMIN"] as const;
const LIST_ROLES = ["SOCIAL_WORKER", "ADMIN", "CARE_WORKER", "GUARDIAN"] as const;
const SUPPLEMENT_ROLES = ["CARE_WORKER", "SOCIAL_WORKER"] as const;
const DETAIL_ROLES = ["CARE_WORKER", "SOCIAL_WORKER", "ADMIN", "GUARDIAN"] as const;

export function reportRoutes(deps: ReportRoutesDeps) {
  const service = createReportsService(deps);
  const guardianService = createGuardianReportsService(deps);
  const guard = createAccessGuard(deps);
  const deliveries = deps.delivery ? createReportDeliveriesService({ ...deps, ...deps.delivery }) : null;

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.get(
      "/reports",
      {
        schema: {
          tags: ["reports"],
          summary: "보고서 목록(커서). 배정된 대상자(관리자는 기관, 보호자는 전달받은 전달본)의 보고서. 이상 소견 건이 위, 그 안에서 최신순. 생성 중은 meta.generatingCount",
          querystring: ReportListQuery,
        },
        onRequest: guard({ roles: LIST_ROLES }),
      },
      async (request) => {
        const actor = requireAuthUser(request);
        if (actor.role === "GUARDIAN") {
          const page = await guardianService.list(actor, request.query, request.traceId);
          return { data: page.items, meta: { nextCursor: page.nextCursor, traceId: request.traceId } };
        }
        const { items, nextCursor, generatingCount } = await service.list(actor, request.query, request.traceId);
        return { data: items, meta: { nextCursor, generatingCount, traceId: request.traceId } };
      },
    );

    app.get(
      "/reports/:reportId",
      {
        schema: { tags: ["reports"], summary: "보고서 상세(본문·근거, 보호자는 전달본). 배정된 담당자. 관리자는 민감 항목을 뺀 응답. 열람은 감사 로그에 남음", params },
        onRequest: guard({ roles: DETAIL_ROLES }),
      },
      async (request) => {
        const actor = requireAuthUser(request);
        const target = actor.role === "GUARDIAN" ? guardianService : service;
        return ok(request.traceId, await target.detail(actor, request.params.reportId, request.traceId));
      },
    );

    app.post(
      "/reports/:reportId/sensitive-views",
      {
        schema: {
          tags: ["reports"],
          summary:
            "민감 항목 펼치기(관리자만, #154). 본문 reason 필수(빈 값·공백뿐 400). 감사 로그(사유 포함)와 같은 트랜잭션이고 남기지 못하면 가리지 않은 값을 주지 않음. 열람 범위는 보안 확인 전",
          params,
          body: SensitiveViewRequest,
        },
        onRequest: guard({ roles: ADMIN }),
      },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        return ok(request.traceId, await service.sensitiveView(requireAuthUser(request), request.params.reportId, request.body.reason, request.traceId));
      },
    );

    app.post(
      "/reports/:reportId/approval",
      {
        schema: {
          tags: ["reports"],
          summary:
            "승인(배정된 사회복지사). 상태 변경·전달 작업(REPORT_DELIVER)·감사 로그가 한 트랜잭션. 검토 대기가 아니면 409. \"입력이 바뀜\"이 켜진 일일 리포트는 다시 생성 전까지 409 REPORT_INPUT_CHANGED. 사건 보고서는 결과 분류·미리 보기 확인이 있어야 함",
          params,
        },
        onRequest: guard({ roles: SOCIAL_WORKER }),
      },
      async (request) => ok(request.traceId, await service.approve(requireAuthUser(request), request.params.reportId, request.traceId)),
    );

    app.patch(
      "/reports/:reportId",
      {
        schema: { tags: ["reports"], summary: "본문 수정(배정된 사회복지사, 검토 대기, 버전 확인)", params, body: ReportEditRequest },
        onRequest: guard({ roles: SOCIAL_WORKER }),
      },
      async (request) => ok(request.traceId, await service.edit(requireAuthUser(request), request.params.reportId, request.body, request.traceId)),
    );

    app.post(
      "/reports/:reportId/rejection",
      {
        schema: { tags: ["reports"], summary: "반려(배정된 사회복지사, 검토 대기인 일일 리포트, 사유 필수)", params, body: ReportRejectionRequest },
        onRequest: guard({ roles: SOCIAL_WORKER }),
      },
      async (request) => ok(request.traceId, await service.reject(requireAuthUser(request), request.params.reportId, request.body.reason, request.traceId)),
    );

    app.post(
      "/reports/:reportId/regeneration",
      {
        schema: {
          tags: ["reports"],
          summary:
            "보완 완료(배정된 생활지원사·사회복지사, 반려된 일일 리포트. 반려된 사건 보고서는 조치한 담당자만, 본문 supplement)와 다시 생성(배정된 사회복지사, 검토 대기 보고서). 새 판으로 다시 만듦",
          params,
          // 일일 리포트·다시 생성은 본문 없이도 부릅니다.
          body: ReportRegenerationRequest.nullish(),
        },
        onRequest: guard({ roles: SUPPLEMENT_ROLES }),
      },
      async (request) => ok(request.traceId, await service.regenerate(requireAuthUser(request), request.params.reportId, request.body, request.traceId)),
    );

    app.get(
      "/reports/:reportId/revisions",
      { schema: { tags: ["reports"], summary: "판과 수정 내역", params }, onRequest: guard({ roles: SOCIAL_WORKER }) },
      async (request) => ok(request.traceId, await service.revisions(requireAuthUser(request), request.params.reportId, request.traceId)),
    );

    app.get(
      "/reports/:reportId/previews",
      {
        schema: { tags: ["reports"], summary: "전달본 미리 보기(audience=AGENCY|GUARDIAN)와 받는 곳", params, querystring: ReportPreviewQuery },
        onRequest: guard({ roles: SOCIAL_WORKER }),
      },
      async (request) =>
        ok(request.traceId, await service.preview(requireAuthUser(request), request.params.reportId, request.query.audience, request.traceId)),
    );

    if (deliveries) {
      app.get(
        "/reports/:reportId/deliveries",
        { schema: { tags: ["reports"], summary: "전달 현황(받는 사람·채널별)", params }, onRequest: guard({ roles: SOCIAL_WORKER }) },
        async (request) => ok(request.traceId, await deliveries.list(requireAuthUser(request), request.params.reportId, request.traceId)),
      );

      app.post(
        "/reports/:reportId/deliveries",
        {
          schema: { tags: ["reports"], summary: "실패한 전달 다시 보내기(DELIVERY_FAILED에서만, 받는 사람마다 정한 횟수까지)", params },
          onRequest: guard({ roles: SOCIAL_WORKER }),
        },
        async (request) => ok(request.traceId, await deliveries.resend(requireAuthUser(request), request.params.reportId, request.traceId)),
      );

      app.get(
        "/report-deliveries/:deliveryId/attachment",
        {
          schema: { tags: ["reports"], summary: "기관에 보낸 PDF 내려받기", params: z.object({ deliveryId: Uuid }) },
          onRequest: guard({ roles: SOCIAL_WORKER }),
        },
        async (request, reply) => {
          const file = await deliveries.attachment(requireAuthUser(request), request.params.deliveryId, request.traceId);
          reply.header("content-type", "application/pdf");
          reply.header("content-disposition", `attachment; filename="${file.filename}"`);
          return reply.send(Buffer.from(file.content));
        },
      );
    }

    app.post(
      "/report-approvals",
      {
        schema: { tags: ["reports"], summary: "일일 리포트 일괄 승인(건별 결과)", body: ReportBulkApprovalRequest },
        onRequest: guard({ roles: SOCIAL_WORKER }),
      },
      async (request) => ok(request.traceId, await service.approveBulk(requireAuthUser(request), request.body.reportIds, request.traceId)),
    );
  };
}
