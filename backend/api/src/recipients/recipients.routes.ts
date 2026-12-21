import {
  RecipientActivityQuery,
  RecipientAssignmentsReplaceRequest,
  RecipientCreateRequest,
  RecipientDetailQuery,
  RecipientListQuery,
  RecipientUpdateRequest,
  Uuid,
} from "@ai-care/contracts";
import { appErrorOf, ok, okList } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createActivityService } from "./activity.service.js";
import { createDashboardService } from "./dashboard.service.js";
import { createGuardianRecipientsService } from "./guardian.service.js";
import { createRecipientsService, type RecipientsDeps } from "./recipients.service.js";

// 대상자·담당자 배정 API (명세 06장 2-2, 이슈 #90). 역할은 라우터가, 배정 확인은 서비스 계층이 합니다.
// 보호자(`GUARDIAN`)는 `GET /recipients` 목록과 상세만 열고, 둘 다 연결된 대상자의 허용 목록입니다(#146, #120). `view`는 열지 않습니다.

export type RecipientRoutesDeps = RecipientsDeps & { jwtSecret: string };

const params = z.object({ recipientId: Uuid });
const STAFF_AND_ADMIN = ["CARE_WORKER", "SOCIAL_WORKER", "ADMIN"] as const;
const LIST_ROLES = [...STAFF_AND_ADMIN, "GUARDIAN"] as const;
/** 대상자 등록·수정과 배정 후보 조회·배정 저장. 사회복지사는 등록은 본인 기관에, 수정·배정은 배정된 대상자만입니다(이슈 #485·#957, 명세 부록 B 352·356번). */
const EDIT_ROLES = ["SOCIAL_WORKER", "ADMIN"] as const;

export function recipientRoutes(deps: RecipientRoutesDeps) {
  const service = createRecipientsService(deps);
  const dashboard = createDashboardService(deps);
  const guardianList = createGuardianRecipientsService(deps);
  const activity = createActivityService(deps);
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.get(
      "/recipients",
      {
        schema: {
          tags: ["recipients"],
          summary: "대상자 목록(커서). 담당자는 배정된 대상자만, 관리자는 전체, 보호자는 연결된 운영 중 대상자의 허용 목록(이름·전화·상태·진행 중 사건·최근 보고서 전달 시각·기관). 상세 주소 없음. view=dashboard면 홈·대시보드 줄(상태 색·배지·기기·진행 중 사건, 운영 중인 대상자), view=offline-cache면 1·2차로 배정된 대상자의 번호·이름·전화번호만(담당자 폰 저장용)",
          querystring: RecipientListQuery,
        },
        onRequest: guard({ roles: LIST_ROLES }),
      },
      async (request, reply) => {
        const { view, ...query } = request.query;
        const actor = requireAuthUser(request);
        if (actor.role === "GUARDIAN") {
          // `view`는 보호자에게 열지 않습니다(403). 보호자는 연결된 운영 중 대상자의 허용 목록만 받습니다.
          if (view !== undefined) {
            throw appErrorOf("AUTH_ROLE_FORBIDDEN");
          }
          const { items, nextCursor } = await guardianList.list(actor, query);
          return okList(request.traceId, items, nextCursor);
        }
        if (view === "offline-cache") {
          const { items, nextCursor } = await service.listOfflineCache(actor, query);
          reply.header("cache-control", "no-store");
          return okList(request.traceId, items, nextCursor);
        }
        if (view === "dashboard") {
          const { items, nextCursor, summary } = await dashboard.list(requireAuthUser(request), query);
          // 상단 요약은 `meta.summary`로 줍니다(명세 06장 8-4).
          return ok(request.traceId, items, { nextCursor, summary });
        }
        const { items, nextCursor } = await service.list(requireAuthUser(request), query);
        return okList(request.traceId, items, nextCursor);
      },
    );

    app.post(
      "/recipients",
      {
        schema: {
          tags: ["recipients"],
          summary: "대상자 등록(사회복지사, 관리자). 등록하면 PREPARING. 사회복지사는 본인 기관에 만들고 본인이 배정되며 응답에 상세 주소 등이 없음",
          body: RecipientCreateRequest,
        },
        onRequest: guard({ roles: EDIT_ROLES }),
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
        schema: {
          tags: ["recipients"],
          summary:
            "대상자 상세(역할별 허용 목록). 담당자는 배정된 대상자만, 보호자는 연결된 대상자만, 관리자는 상세 주소 등을 더해 줌(조회 감사 로그). view=edit는 배정된 사회복지사의 수정 화면용(상세 주소 등 없음)",
          params,
          querystring: RecipientDetailQuery,
        },
        onRequest: guard({ roles: LIST_ROLES }),
      },
      async (request, reply) => {
        const actor = requireAuthUser(request);
        const { view } = request.query;
        if (actor.role === "GUARDIAN" && view !== undefined) {
          throw appErrorOf("AUTH_ROLE_FORBIDDEN");
        }
        const detail =
          actor.role === "GUARDIAN"
            ? await guardianList.get(actor, request.params.recipientId)
            : await service.get(actor, request.params.recipientId, request.traceId, view);
        reply.header("cache-control", "no-store");
        return ok(request.traceId, detail);
      },
    );

    app.get(
      "/recipients/:recipientId/activity",
      {
        schema: { tags: ["recipients"], summary: "날짜별 활동 요약(배정된 담당자). date는 한국 날짜이고 없으면 오늘", params, querystring: RecipientActivityQuery },
        onRequest: guard({ roles: ["CARE_WORKER", "SOCIAL_WORKER"] }),
      },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        return ok(request.traceId, await activity.get(requireAuthUser(request), request.params.recipientId, request.query.date));
      },
    );

    app.patch(
      "/recipients/:recipientId",
      {
        schema: {
          tags: ["recipients"],
          summary: "대상자 수정·상태 변경(관리자). 배정된 사회복지사는 기관·주소 확인함을 뺀 항목을 고치고 상태는 INACTIVE(운영 종료)로만 바꾸며 응답에 상세 주소 등이 없음",
          params,
          body: RecipientUpdateRequest,
        },
        onRequest: guard({ roles: EDIT_ROLES }),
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
        onRequest: guard({ roles: STAFF_AND_ADMIN }),
      },
      async (request) => ok(request.traceId, await service.getAssignments(requireAuthUser(request), request.params.recipientId)),
    );

    app.get(
      "/recipients/:recipientId/assignable-staff",
      {
        schema: {
          tags: ["recipients"],
          summary: "배정 후보(관리자, 배정된 사회복지사). 그 대상자 기관의 ACTIVE 생활지원사·사회복지사의 아이디·이름·역할·수신 가능 여부. 전화번호·이메일 없음, 커서 없이 전체",
          params,
        },
        onRequest: guard({ roles: EDIT_ROLES }),
      },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        return ok(request.traceId, await service.listAssignableStaff(requireAuthUser(request), request.params.recipientId));
      },
    );

    app.put(
      "/recipients/:recipientId/assignments",
      {
        schema: {
          tags: ["recipients"],
          summary: "담당자 배정 전체 교체(관리자, 배정된 사회복지사). 사회복지사가 자신을 빼면 400 VALIDATION_FAILED(self_required)",
          params,
          body: RecipientAssignmentsReplaceRequest,
        },
        onRequest: guard({ roles: EDIT_ROLES }),
      },
      async (request) =>
        ok(request.traceId, await service.replaceAssignments(requireAuthUser(request), request.params.recipientId, request.body, request.traceId)),
    );
  };
}
