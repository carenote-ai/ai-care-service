import { EmergencyCallListQuery, IncidentListQuery, IncidentOutcomeRequest, TimelineNoteCreateRequest, Uuid } from "@ai-care/contracts";
import { ok, okList } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createEmergencyCallsService } from "./emergency-calls.service.js";
import { createIncidentsService, type IncidentsDeps } from "./incidents.service.js";
import { createTimelineService } from "./timeline.service.js";

// 사건 조회 API (명세 03 F-INC-02·F-INC-05, 06장 3-4, 이슈 #130). 역할은 라우터가, 배정 확인은 서비스 계층이 합니다.
// 좌표·열람 연장은 담당자(생활지원사·사회복지사)만 부릅니다. 상세는 보호자도 부르고 보호자용 요약을 받습니다(06장 3-4, #102). 관리자의 상세는 열지 않습니다(403 `AUTH_ROLE_FORBIDDEN`).
// 관리자 화면(F-ADM-02, 이슈 #137)이 쓰는 것: 목록(관리자는 기관 전체), 타임라인, 모의 119 접수 내역. 관리자는 조회만 합니다(01장 7 S17).

export type IncidentRoutesDeps = IncidentsDeps & { jwtSecret: string };

const params = z.object({ incidentId: Uuid });
const STAFF = ["CARE_WORKER", "SOCIAL_WORKER"] as const;
const STAFF_OR_ADMIN = [...STAFF, "ADMIN"] as const;
const ADMIN_ONLY = ["ADMIN"] as const;
const STAFF_OR_GUARDIAN = [...STAFF, "GUARDIAN"] as const;

export function incidentRoutes(deps: IncidentRoutesDeps) {
  const service = createIncidentsService(deps);
  const timeline = createTimelineService({ db: deps.db });
  const emergencyCalls = createEmergencyCallsService({ db: deps.db, cipher: deps.cipher, logger: deps.logger, auditLog: deps.auditLog });
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.get(
      "/incidents",
      {
        schema: {
          tags: ["incidents"],
          summary: "사건 목록(커서). 담당자는 배정된 대상자의 사건만(진행 중 → 대응 중 → 지난 사건), 관리자는 기관 전체. 상세 주소·전화번호 없음",
          querystring: IncidentListQuery,
        },
        preHandler: guard({ roles: STAFF_OR_ADMIN }),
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
          summary:
            "사건 상세. 주소·전화번호는 진행 중이거나 대응 중(조치 뒤 설정한 시간, 연장은 본인만)일 때만 응답에 있음. 건강정보 없음. 보호자는 공유 알림이 켜진 대상자만, 이름과 대응 현황 요약(GD-020)",
          params,
        },
        preHandler: guard({ roles: STAFF_OR_GUARDIAN }),
      },
      async (request, reply) => {
        const user = requireAuthUser(request);
        // 두 응답 모두 이름이 들어 있어 중간에서 저장하지 않게 합니다.
        void reply.header("Cache-Control", "no-store");
        const data =
          user.role === "GUARDIAN" ? await service.guardianDetail(user, request.params.incidentId) : await service.detail(user, request.params.incidentId, request.traceId);
        return ok(request.traceId, data);
      },
    );

    app.put(
      "/incidents/:incidentId/outcome",
      {
        schema: {
          tags: ["incidents"],
          summary:
            "결과 분류(F-INC-04). 1·2차 배정자와 배정된 사회복지사만. 끝난 사건(RESOLVED·DISMISSED)만, 아니면 409 INCIDENT_NOT_CLOSED. 다시 저장 가능. 감사 로그 INCIDENT_RESULT_CLASSIFIED. 응답은 사건 상세",
          params,
          body: IncidentOutcomeRequest,
        },
        preHandler: guard({ roles: STAFF }),
      },
      async (request) => ok(request.traceId, await service.classifyOutcome(requireAuthUser(request), request.params.incidentId, request.body, request.traceId)),
    );

    app.get(
      "/incidents/:incidentId/clips",
      {
        schema: { tags: ["incidents"], summary: "직전 10초 좌표. 보존 기간이 지나면 isExpired가 참이고 좌표가 없음", params },
        preHandler: guard({ roles: STAFF }),
      },
      async (request) => ok(request.traceId, await service.clips(requireAuthUser(request), request.params.incidentId)),
    );

    app.get(
      "/incidents/:incidentId/timeline",
      {
        schema: {
          tags: ["incidents"],
          summary: "사건 타임라인(시간순): 감지, 발송·도착·열람·실패, 단계 전환, 재확인 결과, 119 보류·접수, 조치, 종료. 배정된 담당자와 관리자. 이름·주소 없음",
          params,
        },
        preHandler: guard({ roles: STAFF_OR_ADMIN }),
      },
      async (request) => ok(request.traceId, await timeline.get(requireAuthUser(request), request.params.incidentId)),
    );

    app.post(
      "/incidents/:incidentId/timeline-notes",
      {
        schema: {
          tags: ["incidents"],
          summary: "타임라인 메모 추가(출처 [입력], F-INC-06). 배정된 담당자만. 끝난 사건에도 더함. notedAt은 감지 시각~서버 시각, 없으면 서버 시각",
          params,
          body: TimelineNoteCreateRequest,
        },
        preHandler: guard({ roles: STAFF }),
      },
      async (request, reply) =>
        reply.status(201).send(ok(request.traceId, await timeline.addNote(requireAuthUser(request), request.params.incidentId, request.body))),
    );

    app.get(
      "/emergency-calls",
      {
        schema: {
          tags: ["incidents"],
          summary: "모의 119 접수 내역(커서, 최신순). 관리자만. 사유·접수 결과·정상 회복 알림 시각. 신고 내용(주소) 없음",
          querystring: EmergencyCallListQuery,
        },
        preHandler: guard({ roles: ADMIN_ONLY }),
      },
      async (request) => {
        const { items, nextCursor } = await emergencyCalls.list(requireAuthUser(request), request.query);
        return okList(request.traceId, items, nextCursor);
      },
    );

    app.get(
      "/emergency-calls/:emergencyCallId",
      {
        schema: {
          tags: ["incidents"],
          summary: "모의 119 접수 한 건과 신고 내용(이름, 주소, 나이·성별, 감지 시각, 상황). 관리자만. 조회마다 감사 로그를 남김",
          params: z.object({ emergencyCallId: Uuid }),
        },
        preHandler: guard({ roles: ADMIN_ONLY }),
      },
      async (request, reply) => {
        const data = await emergencyCalls.detail(requireAuthUser(request), request.params.emergencyCallId, request.traceId);
        // 이름과 주소가 든 응답이라 중간에서 저장하지 않게 합니다.
        void reply.header("Cache-Control", "no-store");
        return ok(request.traceId, data);
      },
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

    app.post(
      "/incidents/:incidentId/state-confirmations",
      {
        schema: {
          tags: ["incidents"],
          summary:
            "상태 확인됨(1·2차 담당자, F-ESC-10). 상태를 볼 수 없음인 사건을 회복 확인 대기로 바꿔 체인을 멈춤. 이미 풀렸으면 isConfirmed false. 끝난 사건은 409 INCIDENT_ALREADY_CLOSED",
          params,
        },
        preHandler: guard({ roles: STAFF }),
      },
      async (request) => ok(request.traceId, await service.confirmState(requireAuthUser(request), request.params.incidentId, request.traceId)),
    );
  };
}
