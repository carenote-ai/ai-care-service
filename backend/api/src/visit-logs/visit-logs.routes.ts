import { Uuid, VisitLogCreateRequest, VisitLogUpdateRequest } from "@ai-care/contracts";
import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { confirmationRoutes } from "./confirmation.routes.js";
import { createVisitLogsService, type VisitLogsDeps } from "./visit-logs.service.js";

// 안부확인 입력 API (명세 04 F-VLOG-01·02·05, 06장 2-5·3-6, 이슈 #114). 역할은 라우터가, 배정·작성자 확인은 서비스 계층이 합니다.
// 정의 조회·기록 상세는 담당자(생활지원사·사회복지사), 저장·수정·취소는 생활지원사입니다. 관리자 조회와 민감 항목 가림은 #139 몫입니다.

export type VisitLogRoutesDeps = VisitLogsDeps & { jwtSecret: string };

const params = z.object({ visitLogId: Uuid });
const STAFF = ["CARE_WORKER", "SOCIAL_WORKER"] as const;
const CARE_WORKER = ["CARE_WORKER"] as const;

export function visitLogRoutes(deps: VisitLogRoutesDeps) {
  const service = createVisitLogsService(deps);
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.get(
      "/visit-log-schema",
      {
        schema: { tags: ["visit-logs"], summary: "현재 입력 항목 정의(버전, JSON Schema, 칸별 선택지·보일 조건, 조건 규칙 값). contracts 정의에서 만듦" },
        preHandler: guard({ roles: STAFF }),
      },
      async (request) => ok(request.traceId, service.schema()),
    );

    app.post(
      "/visit-logs",
      {
        schema: {
          tags: ["visit-logs"],
          summary:
            "안부확인 저장(생활지원사, 배정된 대상자). 정의로 검증해 CONFIRMED로 저장(201). 규칙 위반 400(필드별 사유), 배정 아님 403, 같은 날짜 확정 기록이 있으면 409 VISIT_LOG_DUPLICATE. duplicateResolution KEEP_EXISTING이면 저장하지 않고 200",
          body: VisitLogCreateRequest,
        },
        preHandler: guard({ roles: CARE_WORKER }),
      },
      async (request, reply) => {
        const { created, result } = await service.create(requireAuthUser(request), request.body, request.traceId);
        reply.header("cache-control", "no-store");
        return reply.status(created ? 201 : 200).send(ok(request.traceId, result));
      },
    );

    app.get(
      "/visit-logs/:visitLogId",
      {
        schema: { tags: ["visit-logs"], summary: "기록 1건(배정된 담당자). 배정 아님 403, 없음 404. myPermissions.canEdit: 작성자이고 그 날짜 일일 리포트 승인 전", params },
        preHandler: guard({ roles: STAFF }),
      },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        return ok(request.traceId, await service.detail(requireAuthUser(request), request.params.visitLogId));
      },
    );

    app.patch(
      "/visit-logs/:visitLogId",
      {
        schema: {
          tags: ["visit-logs"],
          summary: "기록 수정(작성자, 그 날짜 일일 리포트 승인 전). 바꿀 칸만 보냄. 고친 뒤 전체를 다시 검사. 감사 로그에 남김. 작성자 아님 403, 승인 뒤·교체·취소된 기록 409",
          params,
          body: VisitLogUpdateRequest,
        },
        preHandler: guard({ roles: CARE_WORKER }),
      },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        return ok(request.traceId, await service.update(requireAuthUser(request), request.params.visitLogId, request.body, request.traceId));
      },
    );

    app.post(
      "/visit-logs/:visitLogId/cancellation",
      {
        schema: {
          tags: ["visit-logs"],
          summary: "기록 취소(작성자, 그 날짜 일일 리포트 승인 전). CANCELLED로 남기고 지우지 않음. 확인 전 추출 결과 버리기에도 씀. 감사 로그에 남김",
          params,
        },
        preHandler: guard({ roles: CARE_WORKER }),
      },
      async (request) => ok(request.traceId, await service.cancel(requireAuthUser(request), request.params.visitLogId, request.traceId)),
    );

    await app.register(confirmationRoutes(deps));
  };
}
