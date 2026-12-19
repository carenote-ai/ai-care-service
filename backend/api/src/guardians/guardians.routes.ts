import { CursorQuery, GuardianLinkRequest, Uuid } from "@ai-care/contracts";
import { ok, okList } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createGuardianLinkService } from "./guardian-link.service.js";
import { createGuardiansService, type GuardiansDeps } from "./guardians.service.js";

// 보호자 초대 코드와 연결 API (명세 06장 2-2, 이슈 #119). 관리자와 그 대상자에게 배정된 사회복지사가 씁니다(#958, 보안 확인 전).
// 배정 확인은 서비스가 합니다(배정되지 않은 사회복지사는 403 `RECIPIENT_NOT_ASSIGNED`).
// 보호자 가입은 `POST /users`(`users/signup.routes.ts`)입니다. 로그인한 보호자의 추가 연결 `POST /guardians`(`GD-040`, `P1`, #1002)는 보호자만 씁니다.

export type GuardianRoutesDeps = GuardiansDeps & { jwtSecret: string };

const GUARDIAN_MANAGERS = ["ADMIN", "SOCIAL_WORKER"] as const;
const recipientParams = z.object({ recipientId: Uuid });

export function guardianRoutes(deps: GuardianRoutesDeps) {
  const service = createGuardiansService(deps);
  const linkService = createGuardianLinkService(deps);
  const onRequest = createAccessGuard(deps)({ roles: GUARDIAN_MANAGERS });
  const guardianOnly = createAccessGuard(deps)({ roles: ["GUARDIAN"] });

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.post(
      "/recipients/:recipientId/guardian-invites",
      {
        schema: {
          tags: ["guardians"],
          summary: "보호자 초대 코드 발급(관리자, 배정된 사회복지사). 1회용, auth.guardian_invite_ttl_hour 뒤 만료. 코드 원문은 이 응답에만 있음",
          params: recipientParams,
        },
        onRequest,
      },
      async (request, reply) => {
        const created = await service.issueInvite(requireAuthUser(request), request.params.recipientId, request.traceId);
        // 코드 원문이 든 응답은 어디에도 저장하지 않게 합니다.
        reply.header("cache-control", "no-store");
        return reply.status(201).send(ok(request.traceId, created));
      },
    );

    app.get(
      "/recipients/:recipientId/guardian-invites",
      {
        schema: {
          tags: ["guardians"],
          summary: "보호자 초대 코드 목록(커서, 관리자, 배정된 사회복지사). 대기·사용됨·취소됨·만료. 코드 원문은 없음",
          params: recipientParams,
          querystring: CursorQuery,
        },
        onRequest,
      },
      async (request) => {
        const { items, nextCursor } = await service.listInvites(requireAuthUser(request), request.params.recipientId, request.query);
        return okList(request.traceId, items, nextCursor);
      },
    );

    app.delete(
      "/guardian-invites/:inviteId",
      {
        schema: {
          tags: ["guardians"],
          summary: "보호자 초대 코드 취소(관리자, 배정된 사회복지사). 이미 쓴 코드는 409 REGISTRATION_CODE_USED, 이미 취소한 코드는 204",
          params: z.object({ inviteId: Uuid }),
        },
        onRequest,
      },
      async (request, reply) => {
        await service.cancelInvite(requireAuthUser(request), request.params.inviteId, request.traceId);
        return reply.status(204).send();
      },
    );

    app.get(
      "/recipients/:recipientId/guardians",
      {
        schema: {
          tags: ["guardians"],
          summary: "연결 중인 보호자 목록(커서, 관리자, 배정된 사회복지사). 전화번호는 없음",
          params: recipientParams,
          querystring: CursorQuery,
        },
        onRequest,
      },
      async (request) => {
        const { items, nextCursor } = await service.listGuardians(requireAuthUser(request), request.params.recipientId, request.query);
        return okList(request.traceId, items, nextCursor);
      },
    );

    app.post(
      "/guardians",
      {
        schema: {
          tags: ["guardians"],
          summary: "로그인한 보호자가 초대 코드로 대상자를 더 연결(보호자). 이미 연결 중이면 409 GUARDIAN_ALREADY_LINKED이고 코드는 쓰이지 않음",
          body: GuardianLinkRequest,
        },
        onRequest: guardianOnly,
      },
      async (request, reply) => {
        const linked = await linkService.link(requireAuthUser(request).userId, request.body, request.traceId);
        return reply.status(201).send(ok(request.traceId, linked));
      },
    );

    app.delete(
      "/guardians/:guardianId",
      {
        schema: {
          tags: ["guardians"],
          summary: "보호자 연결 해제(관리자, 배정된 사회복지사). 감사 로그 GUARDIAN_UNLINKED. 이미 끊은 연결은 204",
          params: z.object({ guardianId: Uuid }),
        },
        onRequest,
      },
      async (request, reply) => {
        await service.unlink(requireAuthUser(request), request.params.guardianId, request.traceId);
        return reply.status(204).send();
      },
    );
  };
}
