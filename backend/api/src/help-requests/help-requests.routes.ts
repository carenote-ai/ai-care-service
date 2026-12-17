import { HelpRequestRequest, SelfCheckRequest, Uuid } from "@ai-care/contracts";
import { appErrorOf, ok } from "@ai-care/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createHelpRequestsService, type HelpRequestsDeps, type RecipientPhone } from "./help-requests.service.js";

// 도움 요청 API (명세 03 F-DET-05, F-INC-12, 06장 3-2, 이슈 #170). 대상자 폰 토큰으로만 부릅니다.
// 대상자 폰 토큰(`RECIPIENT` 역할, `recipient_devices`)은 #169가 만듭니다. 그 전에는 서버(`main.ts`)가 이 경로를 열지 않고,
// 시험은 가짜 확인 함수를 넘깁니다. 토큰이 없거나 맞지 않으면 401 `AUTH_TOKEN_INVALID`입니다(끊긴 폰의 401 `DEVICE_TOKEN_REVOKED`는 #169의 확인 함수가 던짐).

/** 요청의 `Authorization` 머리글로 대상자 폰을 확인합니다. 모르는 토큰이면 null. 끊긴 폰이면 확인 함수가 오류를 던집니다. */
export type RecipientDeviceVerifier = (request: FastifyRequest) => Promise<RecipientPhone | null>;

export type HelpRequestRoutesDeps = HelpRequestsDeps & { verifyRecipientDevice: RecipientDeviceVerifier };

declare module "fastify" {
  interface FastifyRequest {
    /** 대상자 폰 토큰으로 확인한 폰. 대상자 폰 경로에서만 채워집니다. */
    recipientPhone?: RecipientPhone;
  }
}

const params = z.object({ incidentId: Uuid });

export function helpRequestRoutes(deps: HelpRequestRoutesDeps) {
  const service = createHelpRequestsService(deps);
  const requirePhone = async (request: FastifyRequest): Promise<void> => {
    const phone = await deps.verifyRecipientDevice(request);
    if (!phone) {
      throw appErrorOf("AUTH_TOKEN_INVALID");
    }
    request.recipientPhone = phone;
  };
  const phoneOf = (request: FastifyRequest): RecipientPhone => request.recipientPhone as RecipientPhone;

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.post(
      "/help-requests",
      {
        schema: {
          tags: ["help-requests"],
          summary: "도움 요청(대상자 폰). 새 사건은 201, 진행 중 사건에 기록하면 200. 취소 유예가 지나면 서버가 119(모의)로 보냄. 1시간 상한을 넘으면 429",
          body: HelpRequestRequest,
        },
        preHandler: requirePhone,
      },
      async (request, reply) => {
        const result = await service.create(phoneOf(request), request.body, request.traceId);
        return reply.status(result.statusCode).send(ok(request.traceId, result.data));
      },
    );

    app.post(
      "/help-requests/:incidentId/cancellation",
      {
        schema: {
          tags: ["help-requests"],
          summary: "도움 요청 취소(대상자 폰). 취소 유예 안에만 받고 사건을 오탐(본인 확인)으로 끝냄. 지났으면 409",
          params,
        },
        preHandler: requirePhone,
      },
      async (request) => ok(request.traceId, await service.cancel(phoneOf(request), request.params.incidentId)),
    );

    app.post(
      "/incidents/:incidentId/self-check",
      {
        schema: {
          tags: ["help-requests"],
          summary: "본인 확인의 답(대상자 폰). OK는 오탐(본인 확인)으로 끝내고 닫은 뒤 확인, HELP는 재확인 없이 바로 119",
          params,
          body: SelfCheckRequest,
        },
        preHandler: requirePhone,
      },
      async (request) => ok(request.traceId, await service.selfCheck(phoneOf(request), request.params.incidentId, request.body, request.traceId)),
    );
  };
}
