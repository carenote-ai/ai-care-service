import { SensitiveViewRequest, Uuid, VisitLogCreateRequest, VisitLogListQuery, VisitLogUpdateRequest } from "@ai-care/contracts";
import { ok, okList } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { confirmationRoutes } from "./confirmation.routes.js";
import { createVisitLogsService, type VisitLogsDeps } from "./visit-logs.service.js";

// 안부확인 입력 API (명세 04 F-VLOG-01·02·05, 06장 2-5·3-6, 이슈 #114). 역할은 라우터가, 배정·작성자 확인은 서비스 계층이 합니다.
// 정의 조회·기록 상세는 담당자(생활지원사·사회복지사), 저장·수정·취소는 생활지원사입니다. 관리자는 목록·기록 1건을 읽기 전용으로 보고 민감 항목은 가립니다(#139). 사유를 받아 펼치는 것은 관리자만입니다(#154).

export type VisitLogRoutesDeps = VisitLogsDeps & { jwtSecret: string };

const params = z.object({ visitLogId: Uuid });
const STAFF = ["CARE_WORKER", "SOCIAL_WORKER"] as const;
const CARE_WORKER = ["CARE_WORKER"] as const;
const STAFF_AND_ADMIN = ["CARE_WORKER", "SOCIAL_WORKER", "ADMIN"] as const;
const ADMIN = ["ADMIN"] as const;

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

    app.get(
      "/visit-logs",
      {
        schema: {
          tags: ["visit-logs"],
          summary:
            "안부확인 목록(커서, F-VLOG-08). 담당자는 배정된 대상자의 기록, 관리자는 모든 대상자의 기록(읽기 전용, 감사 로그에 남음). 확인 전이 위, 그 안에서 방문일 최신순. 취소됨은 status=CANCELLED로만 나옴",
          querystring: VisitLogListQuery,
        },
        preHandler: guard({ roles: STAFF_AND_ADMIN }),
      },
      async (request, reply) => {
        const { items, nextCursor } = await service.list(requireAuthUser(request), request.query, request.traceId);
        reply.header("cache-control", "no-store");
        return okList(request.traceId, items, nextCursor);
      },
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
        schema: { tags: ["visit-logs"], summary: "기록 1건(배정된 담당자, 관리자). 배정 아님 403, 없음 404. myPermissions.canEdit: 작성자이고 그 날짜 일일 리포트 승인 전. 관리자는 메모·체온·혈압 없이 읽고 감사 로그에 남음", params },
        preHandler: guard({ roles: STAFF_AND_ADMIN }),
      },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        return ok(request.traceId, await service.detail(requireAuthUser(request), request.params.visitLogId, request.traceId));
      },
    );

    app.post(
      "/visit-logs/:visitLogId/sensitive-views",
      {
        schema: {
          tags: ["visit-logs"],
          summary:
            "민감 항목 펼치기(관리자만, #154). 본문 reason 필수(빈 값·공백뿐 400). 메모·체온·혈압을 줌. 감사 로그(사유 포함)와 같은 트랜잭션이고 남기지 못하면 값을 주지 않음. 열람 범위는 보안 확인 전",
          params,
          body: SensitiveViewRequest,
        },
        preHandler: guard({ roles: ADMIN }),
      },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        return ok(request.traceId, await service.sensitiveView(requireAuthUser(request), request.params.visitLogId, request.body.reason, request.traceId));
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
