import { DeviceEvent } from "@ai-care/contracts";
import { ok, serverTimeMeta } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { createDeviceEventService, type AuthenticatedDevice, type DeviceEventsDeps } from "./device-events.service.js";

// `POST /api/v1/devices/{deviceId}/events` (06장 2-3, 3-1). 기기 토큰으로 부릅니다.

declare module "fastify" {
  interface FastifyRequest {
    /** 기기 토큰으로 확인한 기기. 기기 경로에서만 채워집니다. */
    device?: AuthenticatedDevice;
  }
}

export function deviceEventRoutes(deps: DeviceEventsDeps) {
  const service = createDeviceEventService(deps);

  return async function register(app: FastifyInstance): Promise<void> {
    app.post(
      "/devices/:deviceId/events",
      {
        schema: {
          tags: ["devices"],
          summary:
            "감지 이벤트 전송 (낙상·heartbeat·활동 요약·섀도 기록 전용). 낙상·섀도 기록은 처음 201, 같은 eventId를 다시 받으면 200과 처음 응답. 활동 요약은 처음 201, 같은 기기·hourStart면 200",
          params: z.object({ deviceId: z.string() }),
          body: DeviceEvent,
        },
        // 형식 검사(400)는 기기 토큰(401)·대상자 상태(409) 다음입니다(F-DET-03 검사 순서). 검사 결과는 처리기에서 다시 봅니다.
        attachValidation: true,
        preValidation: async (request) => {
          const { deviceId } = request.params as { deviceId: string };
          request.device = await service.authenticate(deviceId, request.headers.authorization, request.body, request.traceId);
        },
      },
      async (request, reply) => {
        const result = await service.receive(request.device as AuthenticatedDevice, request.body, request.traceId);
        return reply.status(result.statusCode).send(ok(request.traceId, result.data, serverTimeMeta()));
      },
    );
  };
}

export type { DeviceEventsDeps } from "./device-events.service.js";
