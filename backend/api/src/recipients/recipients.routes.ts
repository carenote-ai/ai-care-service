import {
  RecipientAssignmentsReplaceRequest,
  RecipientCreateRequest,
  RecipientListQuery,
  RecipientUpdateRequest,
  Uuid,
} from "@ai-care/contracts";
import { ok, okList } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createDashboardService } from "./dashboard.service.js";
import { createRecipientsService, type RecipientsDeps } from "./recipients.service.js";

// 대상자·담당자 배정 API (명세 06장 2-2, 이슈 #90). 역할은 라우터가, 배정 확인은 서비스 계층이 합니다.
// 보호자(`GUARDIAN`)의 제한 필드 응답은 contracts에 없어 이 PR에서 열지 않습니다(담당자·관리자만).

export type RecipientRoutesDeps = RecipientsDeps & { jwtSecret: string };

const params = z.object({ recipientId: Uuid });
const STAFF_AND_ADMIN = ["CARE_WORKER", "SOCIAL_WORKER", "ADMIN"] as const;

/**
 * `GET /recipients`의 `view`. 명세 06장 8-4의 `dashboard`만 있습니다(없으면 기본 목록).
 * contracts의 `RecipientListQuery`에는 아직 없어 이 라우트에서 더합니다(이슈 #289: contracts는 바꾸지 않음).
 */
const RecipientListRouteQuery = RecipientListQuery.extend({ view: z.enum(["dashboard"]).optional() });

export function recipientRoutes(deps: RecipientRoutesDeps) {
  const service = createRecipientsService(deps);
  const dashboard = createDashboardService(deps);
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.get(
      "/recipients",
      {
        schema: {
          tags: ["recipients"],
          summary: "대상자 목록(커서). 담당자는 배정된 대상자만, 관리자는 전체. 상세 주소 없음. view=dashboard면 홈·대시보드 줄(상태 색·배지·기기·진행 중 사건, 운영 중인 대상자)",
          querystring: RecipientListRouteQuery,
        },
        preHandler: guard({ roles: STAFF_AND_ADMIN }),
      },
      async (request) => {
        const { view, ...query } = request.query;
        if (view === "dashboard") {
          const { items, nextCursor } = await dashboard.list(requireAuthUser(request), query);
          return okList(request.traceId, items, nextCursor);
        }
        const { items, nextCursor } = await service.list(requireAuthUser(request), query);
        return okList(request.traceId, items, nextCursor);
      },
    );

    app.post(
      "/recipients",
      {
        schema: { tags: ["recipients"], summary: "대상자 등록(관리자). 등록하면 PREPARING", body: RecipientCreateRequest },
        preHandler: guard({ roles: ["ADMIN"] }),
      },
      async (request, reply) => {
        const created = await service.create(requireAuthUser(request), request.body, request.traceId);
        reply.header("cache-control", "no-store");
        return reply.status(201).send(ok(request.traceId, created));
      },
    );

    app.get(
      "/recipients/:recipientId",
      {
        schema: { tags: ["recipients"], summary: "대상자 상세. 담당자는 배정된 대상자만, 관리자는 상세 주소 등을 더해 줌(조회 감사 로그)", params },
        preHandler: guard({ roles: STAFF_AND_ADMIN }),
      },
      async (request, reply) => {
        const detail = await service.get(requireAuthUser(request), request.params.recipientId, request.traceId);
        reply.header("cache-control", "no-store");
        return ok(request.traceId, detail);
      },
    );

    app.patch(
      "/recipients/:recipientId",
      {
        schema: { tags: ["recipients"], summary: "대상자 수정·상태 변경(관리자)", params, body: RecipientUpdateRequest },
        preHandler: guard({ roles: ["ADMIN"] }),
      },
      async (request, reply) => {
        const updated = await service.update(requireAuthUser(request), request.params.recipientId, request.body, request.traceId);
        reply.header("cache-control", "no-store");
        return ok(request.traceId, updated);
      },
    );

    app.get(
      "/recipients/:recipientId/assignments",
      {
        schema: { tags: ["recipients"], summary: "담당자 배정 조회. 관리자와 그 대상자에 배정된 담당자. 담당자마다 수신 가능 여부", params },
        preHandler: guard({ roles: STAFF_AND_ADMIN }),
      },
      async (request) => ok(request.traceId, await service.getAssignments(requireAuthUser(request), request.params.recipientId)),
    );

    app.put(
      "/recipients/:recipientId/assignments",
      {
        schema: { tags: ["recipients"], summary: "담당자 배정 전체 교체(관리자)", params, body: RecipientAssignmentsReplaceRequest },
        preHandler: guard({ roles: ["ADMIN"] }),
      },
      async (request) =>
        ok(request.traceId, await service.replaceAssignments(requireAuthUser(request), request.params.recipientId, request.body, request.traceId)),
    );
  };
}
