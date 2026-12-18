import { DeviceListQuery, DeviceRegistrationCodeCreateRequest, DeviceRegistrationRequest, DeviceUpdateRequest, Uuid } from "@ai-care/contracts";
import { ok, okList } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createDeviceManagementService, type DeviceManagementDeps } from "./device-management.service.js";

// 기기 등록 코드(QR)·기기 목록·위치 라벨 수정·토큰 폐기 API (명세 06장 2-3, 이슈 #94).
// 역할은 라우터가, 배정·관리자 확인은 서비스 계층이 한 번 더 합니다. 등록 코드 교환 `POST /devices`(#96)는 인증 없이 등록 코드로 받습니다.

export type DeviceManagementRoutesDeps = DeviceManagementDeps;

const STAFF_AND_ADMIN = ["CARE_WORKER", "SOCIAL_WORKER", "ADMIN"] as const;
const ADMIN_ONLY = ["ADMIN"] as const;
/** 등록 코드 발급·상태 조회. 생활지원사의 배정 확인은 서비스 계층이 합니다(부록 B 334번). */
const CODE_ISSUERS = ["ADMIN", "CARE_WORKER"] as const;
/** 감지 폰 수정·폐기: 관리자와 배정된 생활지원사(F-DEV-05, #958, 보안 확인 전). 배정 확인은 서비스가 합니다. */
const DEVICE_MANAGERS = ["ADMIN", "CARE_WORKER"] as const;
const recipientParams = z.object({ recipientId: Uuid });
const deviceParams = z.object({ deviceId: Uuid });
const codeParams = z.object({ codeId: Uuid });

export function deviceManagementRoutes(deps: DeviceManagementRoutesDeps) {
  const service = createDeviceManagementService(deps);
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.post(
      "/recipients/:recipientId/device-registration-codes",
      {
        schema: {
          tags: ["devices"],
          summary: "기기 등록 코드(QR) 발급(관리자, 배정된 생활지원사). 1회용, auth.device_code_ttl_min 뒤 만료. 코드 원문은 이 응답에만 있음",
          params: recipientParams,
          body: DeviceRegistrationCodeCreateRequest,
        },
        onRequest: guard({ roles: CODE_ISSUERS }),
      },
      async (request, reply) => {
        const created = await service.issueRegistrationCode(requireAuthUser(request), request.params.recipientId, request.body, request.traceId);
        // 코드 원문이 든 응답은 어디에도 저장하지 않게 합니다.
        reply.header("cache-control", "no-store");
        return reply.status(201).send(ok(request.traceId, created));
      },
    );

    app.post(
      "/devices",
      {
        schema: {
          tags: ["devices"],
          summary: "등록 코드 교환(감지 폰, 인증 없음). 1회용 코드로 기기 토큰을 받음. 쓴 코드 409 REGISTRATION_CODE_USED, 만료·없는 코드 409 REGISTRATION_CODE_EXPIRED",
          body: DeviceRegistrationRequest,
        },
      },
      async (request, reply) => {
        const registered = await service.register(request.body, request.traceId);
        // 기기 토큰과 대상자 이름·주소가 든 응답은 어디에도 저장하지 않게 합니다.
        reply.header("cache-control", "no-store");
        return reply.status(201).send(ok(request.traceId, registered));
      },
    );

    app.get(
      "/device-registration-codes/:codeId",
      {
        schema: { tags: ["devices"], summary: "등록 코드 상태(대기·사용됨·만료)와 등록된 기기(관리자, 배정된 생활지원사)", params: codeParams },
        onRequest: guard({ roles: CODE_ISSUERS }),
      },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        return ok(request.traceId, await service.getRegistrationCodeStatus(requireAuthUser(request), request.params.codeId));
      },
    );

    app.get(
      "/recipients/:recipientId/devices",
      {
        schema: {
          tags: ["devices"],
          summary: "대상자의 기기 목록(커서). 배정된 담당자와 관리자. 배정되지 않은 담당자는 403 RECIPIENT_NOT_ASSIGNED",
          params: recipientParams,
          querystring: DeviceListQuery,
        },
        onRequest: guard({ roles: STAFF_AND_ADMIN }),
      },
      async (request) => {
        const { items, nextCursor } = await service.listForRecipient(requireAuthUser(request), request.params.recipientId, request.query);
        return okList(request.traceId, items, nextCursor);
      },
    );

    app.get(
      "/devices",
      {
        schema: { tags: ["devices"], summary: "전체 기기 목록(커서, 관리자). 대상자 번호·이름 포함", querystring: DeviceListQuery },
        onRequest: guard({ roles: ADMIN_ONLY }),
      },
      async (request) => {
        const { items, nextCursor } = await service.listAll(requireAuthUser(request), request.query);
        return okList(request.traceId, items, nextCursor);
      },
    );

    app.patch(
      "/devices/:deviceId",
      {
        schema: {
          tags: ["devices"],
          summary: "기기 위치 라벨·표시 이름·데모 모드 허용 수정(관리자, 배정된 생활지원사). 데모 모드 허용은 관리자만(생활지원사가 보내면 403 AUTH_ROLE_FORBIDDEN)",
          params: deviceParams,
          body: DeviceUpdateRequest,
        },
        onRequest: guard({ roles: DEVICE_MANAGERS }),
      },
      async (request) => ok(request.traceId, await service.update(requireAuthUser(request), request.params.deviceId, request.body)),
    );

    app.post(
      "/devices/:deviceId/revocation",
      {
        schema: { tags: ["devices"], summary: "기기 토큰 폐기(관리자, 배정된 생활지원사). 이후 그 토큰의 요청은 401 DEVICE_TOKEN_REVOKED", params: deviceParams },
        onRequest: guard({ roles: DEVICE_MANAGERS }),
      },
      async (request) => ok(request.traceId, await service.revoke(requireAuthUser(request), request.params.deviceId, request.traceId)),
    );
  };
}
