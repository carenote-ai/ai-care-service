import { PushTokenRegisterRequest, PushTokenUpdateRequest, Uuid } from "@ai-care/contracts";
import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { FastifyRequest } from "fastify";
import { createAccessGuard, requireAuthUser, type AccessGuardDeps } from "../auth/access.js";
import type { Outbox } from "@ai-care/shared/queue";
import { registerPushToken, removePushToken, updatePushToken, type ActivationHook, type PushTokenOwner } from "./push-tokens.service.js";

// `POST /api/v1/push-tokens`, `PATCH`·`DELETE /api/v1/push-tokens/{pushTokenId}` (명세 06장 2, F-AUTH-06, 이슈 #97).
// 승인 대기(`PENDING`) 계정도 등록·보고·삭제할 수 있습니다(승인 푸시용, `allowInactive`). 담당자·보호자만 부릅니다.
// 대상자 폰(F-AUTH-11, #169)도 자기 대상자 폰 토큰으로 같은 경로를 부릅니다(#97과 같은 방식). 푸시 토큰의 주인은 사용자 대신 `recipient_devices` 행입니다.
// `PATCH`·`DELETE`는 본인 토큰만 다룹니다.

export interface PushTokenRoutesDeps extends AccessGuardDeps {
  /** 1·2차 담당자의 토큰 등록·알림 권한 보고 뒤 운영 중 자동 전환(#956)을 검사합니다. 없으면 검사하지 않습니다. */
  activation?: { outbox: Pick<Outbox, "publishNow">; offlineThresholdSec: number };
}

const REGISTRANTS = ["CARE_WORKER", "SOCIAL_WORKER", "GUARDIAN", "RECIPIENT"] as const;

/** 가드를 거친 요청의 주인. 대상자 폰 토큰이면 그 폰, 아니면 로그인한 사용자 */
const ownerOf = (request: FastifyRequest): PushTokenOwner =>
  request.recipientPhone ? { recipientDeviceId: request.recipientPhone.recipientDeviceId } : { userId: requireAuthUser(request).userId };
const TokenParams = z.object({ pushTokenId: Uuid });

export function pushTokenRoutes(deps: PushTokenRoutesDeps) {
  const guard = createAccessGuard(deps);
  const hookOf = (traceId: string): ActivationHook | undefined => (deps.activation ? { ...deps.activation, traceId } : undefined);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.post(
      "/push-tokens",
      {
        schema: {
          tags: ["push-tokens"],
          summary: "푸시(FCM) 토큰 등록. 같은 토큰이 있으면 그 행을 지금 사용자와 설정으로 덮어씀. 승인 대기 계정도 허용",
          body: PushTokenRegisterRequest,
        },
        preHandler: guard({ roles: REGISTRANTS, allowInactive: true }),
      },
      async (request, reply) => {
        const data = await registerPushToken(deps.db, ownerOf(request), request.body, hookOf(request.traceId));
        return reply.status(201).send(ok(request.traceId, data));
      },
    );

    app.patch(
      "/push-tokens/:pushTokenId",
      {
        schema: { tags: ["push-tokens"], summary: "앱의 알림 권한과 \"긴급\" 채널 상태 보고", params: TokenParams, body: PushTokenUpdateRequest },
        preHandler: guard({ roles: REGISTRANTS, allowInactive: true }),
      },
      async (request) => {
        return ok(request.traceId, await updatePushToken(deps.db, ownerOf(request), request.params.pushTokenId, request.body, hookOf(request.traceId)));
      },
    );

    app.delete(
      "/push-tokens/:pushTokenId",
      {
        schema: { tags: ["push-tokens"], summary: "푸시 토큰 삭제", params: TokenParams },
        preHandler: guard({ roles: REGISTRANTS, allowInactive: true }),
      },
      async (request) => {
        await removePushToken(deps.db, ownerOf(request), request.params.pushTokenId);
        return ok(request.traceId, null);
      },
    );
  };
}
