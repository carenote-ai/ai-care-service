import { IncidentListQuery, Uuid } from "@ai-care/contracts";
import { ok, okList } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createIncidentsService, type IncidentsDeps } from "./incidents.service.js";

// 사건 조회 API (명세 03 F-INC-02·F-INC-05, 06장 3-4, 이슈 #130). 역할은 라우터가, 배정 확인은 서비스 계층이 합니다.
// 담당자(생활지원사·사회복지사)만 부릅니다. 보호자·관리자의 응답(06장 3-4 "보호자가 부르면 …")은 이 이슈의 범위가 아니라 열지 않습니다(403 `AUTH_ROLE_FORBIDDEN`).

export type IncidentRoutesDeps = IncidentsDeps & { jwtSecret: string };

const params = z.object({ incidentId: Uuid });
const STAFF = ["CARE_WORKER", "SOCIAL_WORKER"] as const;

export function incidentRoutes(deps: IncidentRoutesDeps) {
  const service = createIncidentsService(deps);
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.get(
      "/incidents",
      {
        schema: {
          tags: ["incidents"],
          summary: "사건 목록(커서). 배정된 대상자의 사건만. 진행 중 → 대응 중 → 지난 사건. 상세 주소·전화번호 없음",
          querystring: IncidentListQuery,
        },
        preHandler: guard({ roles: STAFF }),
      },
      async (request) => {
        const { items, nextCursor } = await service.list(requireAuthUser(request), request.query);
        return okList(request.traceId, items, nextCursor);
      },
    );

    app.get(
      "/incidents/:incidentId",
      {
        schema: {
          tags: ["incidents"],
          summary: "사건 상세. 주소·전화번호는 진행 중이거나 대응 중(조치 뒤 설정한 시간, 연장은 본인만)일 때만 응답에 있음. 건강정보 없음",
          params,
        },
        preHandler: guard({ roles: STAFF }),
      },
      async (request) => ok(request.traceId, await service.detail(requireAuthUser(request), request.params.incidentId, request.traceId)),
    );

    app.get(
      "/incidents/:incidentId/clips",
      {
        schema: { tags: ["incidents"], summary: "직전 10초 좌표. 보존 기간이 지나면 isExpired가 참이고 좌표가 없음", params },
        preHandler: guard({ roles: STAFF }),
      },
      async (request) => ok(request.traceId, await service.clips(requireAuthUser(request), request.params.incidentId)),
    );

    app.post(
      "/incidents/:incidentId/contact-view-extensions",
      {
        schema: {
          tags: ["incidents"],
          summary: "조치 뒤 열람 연장. 조치한 본인만, 끝나기 10분 전부터, 설정한 횟수까지. 안 되면 409 CONTACT_VIEW_EXTEND_NOT_ALLOWED",
          params,
        },
        preHandler: guard({ roles: STAFF }),
      },
      async (request) => ok(request.traceId, await service.extendContactView(requireAuthUser(request), request.params.incidentId, request.traceId)),
    );
  };
}
