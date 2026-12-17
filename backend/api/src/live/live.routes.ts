import { Uuid } from "@ai-care/contracts";
import { appErrorOf, ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import type { schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { LiveService } from "./live.service.js";

// 실시간 열람 API (명세 03 F-LIVE-01·F-LIVE-05, 06장 2·3-5, 이슈 #182).
// 열람 토큰은 1·2차 담당자와 보호자, 연장은 담당자(서비스가 1·2차만 받음)만 부릅니다. 관리자 토큰은 403입니다(01장 7 S17).
// LiveKit webhook은 로그인 없이 받고 서명으로만 확인합니다. 본문은 서명을 확인하려고 파싱 전의 문자열 그대로 받습니다.

export interface LiveRoutesDeps {
  db: NodePgDatabase<typeof schema>;
  jwtSecret: string;
  service: LiveService;
}

const params = z.object({ incidentId: Uuid });
const STAFF = ["CARE_WORKER", "SOCIAL_WORKER"] as const;
const STAFF_OR_GUARDIAN = [...STAFF, "GUARDIAN"] as const;
/** LiveKit이 webhook에 붙이는 형식. 이 경로 안에서만 문자열로 받습니다. */
const WEBHOOK_CONTENT_TYPES = ["application/webhook+json", "application/json"];
/** webhook 본문 최대 크기. 입장·퇴장 이벤트는 수 KB라 넉넉히 둔 값입니다(명세에 값이 없음). */
const WEBHOOK_BODY_LIMIT = 64 * 1024;

export function liveRoutes(deps: LiveRoutesDeps) {
  const guard = createAccessGuard(deps);
  const { service } = deps;

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.post(
      "/incidents/:incidentId/live-tokens",
      {
        schema: {
          tags: ["incidents"],
          summary:
            "실시간 열람 토큰. 1·2차 담당자와 공유 알림이 켜진 대상자의 보호자. 1차 알림부터 열람 시간 안에서만. 끝났으면 403 LIVE_ACCESS_EXPIRED. 영상 미동의는 video null",
          params,
        },
        preHandler: guard({ roles: STAFF_OR_GUARDIAN }),
      },
      async (request, reply) => {
        // 토큰이 든 응답이라 중간에서 저장하지 않게 합니다.
        void reply.header("Cache-Control", "no-store");
        return ok(request.traceId, await service.issueTokens(requireAuthUser(request), request.params.incidentId, request.traceId));
      },
    );

    app.post(
      "/incidents/:incidentId/live-extensions",
      {
        schema: {
          tags: ["incidents"],
          summary: "실시간 열람 연장. 사건 진행 중 1·2차 담당자만, 누른 시각부터 다시 열람 시간만큼, 사건당 설정한 횟수까지. 안 되면 409 LIVE_EXTEND_NOT_ALLOWED",
          params,
        },
        preHandler: guard({ roles: STAFF }),
      },
      async (request) => ok(request.traceId, await service.extend(requireAuthUser(request), request.params.incidentId, request.traceId)),
    );
  };
}

/** `POST /webhooks/livekit`. 서명이 틀리면 401 `AUTH_TOKEN_INVALID`. 로그인 경로와 섞이지 않게 따로 등록합니다. */
export function liveKitWebhookRoutes(deps: Pick<LiveRoutesDeps, "service">) {
  return async function register(app: FastifyInstance): Promise<void> {
    app.removeAllContentTypeParsers();
    app.addContentTypeParser(WEBHOOK_CONTENT_TYPES, { parseAs: "string", bodyLimit: WEBHOOK_BODY_LIMIT }, (_request, body, done) => done(null, body));

    app.post("/webhooks/livekit", { schema: { tags: ["incidents"], summary: "LiveKit 입장·퇴장 webhook(서명 검증). 시청자의 입장·퇴장을 감사 로그에 남김" } }, async (request, reply) => {
      const body = typeof request.body === "string" ? request.body : "";
      const isVerified = await deps.service.handleWebhook(body, request.headers.authorization, request.traceId);
      if (!isVerified) {
        throw appErrorOf("AUTH_TOKEN_INVALID");
      }
      void reply.code(200);
      return ok(request.traceId, { isReceived: true });
    });
  };
}
