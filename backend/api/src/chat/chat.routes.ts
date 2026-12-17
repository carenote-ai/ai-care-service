import { ChatQuestionRequest } from "@ai-care/contracts";
import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createChatService, type ChatActorRole, type ChatServiceDeps } from "./chat.service.js";

// `POST /chat/questions` (명세 06장 2-7, F-CHAT-03, 이슈 #167). 담당자(생활지원사·사회복지사)와 보호자만 부릅니다.
// 관리자와 대상자 폰 토큰은 403 `AUTH_ROLE_FORBIDDEN`입니다. 범위의 권한(배정·전달)은 검색(#166)이 확인합니다.

export type ChatRoutesDeps = ChatServiceDeps & { jwtSecret: string };

const CHAT_ROLES = ["CARE_WORKER", "SOCIAL_WORKER", "GUARDIAN"] as const satisfies readonly ChatActorRole[];

export function chatRoutes(deps: ChatRoutesDeps) {
  const service = createChatService(deps);
  const guard = createAccessGuard({ db: deps.db, jwtSecret: deps.jwtSecret });

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.post(
      "/chat/questions",
      {
        schema: {
          tags: ["chat"],
          summary:
            "보고서 질문(담당자·보호자). 볼 수 있는 보고서 조각만 근거로 문장마다 출처를 붙여 답함. 집계 질문은 통계 안내. 분당 횟수를 넘으면 429, 몰리면 503. 질문·답은 저장하지 않음",
          body: ChatQuestionRequest,
        },
        preHandler: guard({ roles: CHAT_ROLES }),
      },
      async (request) => {
        const actor = requireAuthUser(request);
        const data = await service.ask({ userId: actor.userId, role: actor.role as ChatActorRole }, request.body, request.traceId);
        return ok(request.traceId, data);
      },
    );
  };
}
