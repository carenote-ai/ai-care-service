import { ActionRequest, CloseCheckReplyRequest, DispatchCheckRequest, Uuid } from "@ai-care/contracts";
import { ok, type SendOpsAlert } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createActionsService, type ActionsDeps } from "./actions.service.js";
import { createIncidentChecksAfterClose, createIncidentChecksService, type IncidentChecksAfterCloseDeps } from "./checks.service.js";

// 조치 기록 API (명세 03 F-INC-03, 06장 3-2, 이슈 #108). 담당자(생활지원사·사회복지사) 역할만 부릅니다.
// 관리자·보호자는 403 `AUTH_ROLE_FORBIDDEN`이고, 1·2차 배정 확인은 서비스 계층이 합니다.
// 닫은 뒤 확인의 답·도착 확인의 답(F-INC-10·11, #135)도 같은 역할만 부르고, 받는 사람인지는 서비스가 봅니다.

export type ActionRoutesDeps = ActionsDeps & {
  jwtSecret: string;
  /** 출동 확인 끝의 119 보류 운영 알림(#135). 생략하면 보내지 않습니다(시험). */
  sendOpsAlert?: SendOpsAlert;
  /** 닫은 뒤 확인의 관찰을 시작할 때 사건 모드를 다시 켭니다(#135). 생략하면 보내지 않습니다. */
  startIncidentMode?: IncidentChecksAfterCloseDeps["startIncidentMode"];
  /** 도착 확인이 "도착함"으로 끝나면 커밋 뒤 사건 모드를 끌 수 있는지 봅니다(#135). 생략하면 부르지 않습니다. */
  stopIncidentModeIfDone?: (input: { incidentId: string; traceId: string }) => Promise<unknown>;
};

const skipOpsAlert: SendOpsAlert = async () => ({ status: "DUPLICATE" });

const params = z.object({ incidentId: Uuid });
const STAFF = ["CARE_WORKER", "SOCIAL_WORKER"] as const;

export function actionRoutes(deps: ActionRoutesDeps) {
  // 조치가 사건을 끝내면 닫은 뒤 확인·출동 확인을 시작합니다(#135). 부르는 쪽이 `afterClose`를 넘기면 그것을 씁니다.
  const afterClose =
    deps.afterClose ??
    createIncidentChecksAfterClose({ config: deps.config, logger: deps.logger, ...(deps.startIncidentMode ? { startIncidentMode: deps.startIncidentMode } : {}) });
  const service = createActionsService({ ...deps, afterClose });
  const checks = createIncidentChecksService({
    db: deps.db,
    outbox: deps.outbox,
    config: deps.config,
    logger: deps.logger,
    sendOpsAlert: deps.sendOpsAlert ?? skipOpsAlert,
    actions: service,
    ...(deps.incidentUpdated ? { incidentUpdated: deps.incidentUpdated } : {}),
    ...(deps.stopIncidentModeIfDone ? { stopIncidentModeIfDone: deps.stopIncidentModeIfDone } : {}),
  });
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.post(
      "/incidents/:incidentId/actions",
      {
        schema: {
          tags: ["incidents"],
          summary:
            "조치 기록(1·2차 담당자). 오탐·현장 대응은 종료 수단 필수. 같은 요청 ID는 처음 결과를 돌려줌. 이미 끝난 사건은 409(119 신고 우선순위 예외 둘). 저장되면 체인이 멈춤",
          params,
          body: ActionRequest,
        },
        preHandler: guard({ roles: STAFF }),
      },
      async (request) => ok(request.traceId, await service.record(requireAuthUser(request), request.params.incidentId, request.body, request.traceId)),
    );

    app.post(
      "/incidents/:incidentId/close-check-replies",
      {
        schema: {
          tags: ["incidents"],
          summary:
            "닫은 뒤 확인의 답(확인 알림을 받은 담당자). 119 신고는 조치 기록(오탐 뒤 119)으로 저장. 오탐으로 닫은 지 reopen_window_min 안에만 받음",
          params,
          body: CloseCheckReplyRequest,
        },
        preHandler: guard({ roles: STAFF }),
      },
      async (request) => ok(request.traceId, await checks.replyCloseCheck(requireAuthUser(request), request.params.incidentId, request.body, request.traceId)),
    );

    app.post(
      "/incidents/:incidentId/dispatch-checks",
      {
        schema: {
          tags: ["incidents"],
          summary: "도착 확인의 답(현장 출동으로 끝낸 본인). 도착함이면 끝, 가는 중이면 dispatch_check_min 뒤 다시 물음, 못 감이면 119 보류",
          params,
          body: DispatchCheckRequest,
        },
        preHandler: guard({ roles: STAFF }),
      },
      async (request) => ok(request.traceId, await checks.replyDispatchCheck(requireAuthUser(request), request.params.incidentId, request.body, request.traceId)),
    );
  };
}
