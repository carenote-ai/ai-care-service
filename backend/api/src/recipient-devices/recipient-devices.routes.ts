import { RecipientDeviceListQuery, RecipientDeviceRegistrationRequest, RecipientRegistrationCodeCreateRequest, Uuid } from "@ai-care/contracts";
import { appErrorOf, ok, okList } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { bearerTokenOf, authenticateRecipientDevice } from "./recipient-device-auth.js";
import { createRecipientDevicesService, type RecipientDevicesDeps } from "./recipient-devices.service.js";

// 대상자 폰 등록 API (명세 06장 2-1, 02 F-AUTH-11, 이슈 #169).
// 발급·현황·끊기는 관리자와 배정된 생활지원사(#958, 보안 확인 전), 등록 교환은 인증 없음(등록 코드가 자격), `me`는 대상자 폰 토큰입니다.

const recipientParams = z.object({ recipientId: Uuid });
const deviceParams = z.object({ recipientDeviceId: Uuid });
/** 배정 확인은 서비스가 합니다(배정되지 않은 생활지원사는 403 `RECIPIENT_NOT_ASSIGNED`). */
const PHONE_MANAGERS = ["ADMIN", "CARE_WORKER"] as const;

export function recipientDevicesRoutes(deps: RecipientDevicesDeps) {
  const service = createRecipientDevicesService(deps);
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.post(
      "/recipients/:recipientId/recipient-registration-codes",
      {
        schema: {
          tags: ["recipient-devices"],
          summary: "대상자 폰 등록 코드(QR) 발급(관리자, 배정된 생활지원사). 1회용, auth.device_code_ttl_min 뒤 만료. 코드 원문은 이 응답에만 있음",
          params: recipientParams,
          body: RecipientRegistrationCodeCreateRequest.nullish(),
        },
        onRequest: guard({ roles: PHONE_MANAGERS }),
      },
      async (request, reply) => {
        const created = await service.issueCode(requireAuthUser(request), request.params.recipientId, request.traceId);
        reply.header("cache-control", "no-store");
        return reply.status(201).send(ok(request.traceId, created));
      },
    );

    app.post(
      "/recipient-devices",
      {
        schema: {
          tags: ["recipient-devices"],
          summary: "등록 코드 교환(대상자 폰, 인증 없음). 쓴 코드 409 REGISTRATION_CODE_USED, 만료·없는 코드 409 REGISTRATION_CODE_EXPIRED",
          body: RecipientDeviceRegistrationRequest,
        },
      },
      async (request, reply) => {
        const registered = await service.register(request.body, request.traceId);
        // 대상자 폰 토큰이 든 응답은 어디에도 저장하지 않게 합니다.
        reply.header("cache-control", "no-store");
        return reply.status(201).send(ok(request.traceId, registered));
      },
    );

    app.get(
      "/recipient-devices/me",
      { schema: { tags: ["recipient-devices"], summary: "내 등록 상태(대상자 폰 토큰). 끊긴 폰은 401 DEVICE_TOKEN_REVOKED" } },
      async (request) => {
        const token = bearerTokenOf(request);
        const phone = token === null ? null : await authenticateRecipientDevice(deps, token);
        if (!phone) {
          throw appErrorOf("AUTH_TOKEN_INVALID");
        }
        return ok(request.traceId, await service.me(phone));
      },
    );

    app.get(
      "/recipients/:recipientId/recipient-devices",
      {
        schema: { tags: ["recipient-devices"], summary: "대상자 폰 등록 현황(관리자, 배정된 생활지원사, 커서)", params: recipientParams, querystring: RecipientDeviceListQuery },
        onRequest: guard({ roles: PHONE_MANAGERS }),
      },
      async (request) => {
        const { items, nextCursor } = await service.list(requireAuthUser(request), request.params.recipientId, request.query);
        return okList(request.traceId, items, nextCursor);
      },
    );

    app.post(
      "/recipient-devices/:recipientDeviceId/revocation",
      {
        schema: {
          tags: ["recipient-devices"],
          summary: "대상자 폰 연결 끊기(관리자, 배정된 생활지원사). 이후 그 폰 토큰의 요청은 401 DEVICE_TOKEN_REVOKED",
          params: deviceParams,
        },
        onRequest: guard({ roles: PHONE_MANAGERS }),
      },
      async (request) => ok(request.traceId, await service.revoke(requireAuthUser(request), request.params.recipientDeviceId, request.traceId)),
    );
  };
}
