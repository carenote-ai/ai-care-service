import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createSettingsService, type SettingsDeps } from "./settings.service.js";

// `GET /api/v1/settings/detection` (명세 06장 2-6, F-ADM-04, 이슈 #198). 관리자만 부릅니다.
// 설정을 바꾸는 경로(POST·PUT·PATCH·DELETE)는 두지 않습니다. 값은 Git의 `config/detection.yaml`에서만 바꿉니다.

export type SettingsRoutesDeps = SettingsDeps & { jwtSecret: string };

export function settingsRoutes(deps: SettingsRoutesDeps) {
  const guard = createAccessGuard(deps);
  const service = createSettingsService(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.get(
      "/settings/detection",
      {
        schema: {
          tags: ["settings"],
          summary: "현재 프로필(operation·demo)과 그 프로필을 적용한 설정값. 관리자만, 읽기 전용. 조회는 감사 로그 ADMIN_SETTINGS_VIEWED로 남김",
        },
        preHandler: guard({ roles: ["ADMIN"] }),
      },
      async (request, reply) => {
        const data = await service.view(requireAuthUser(request), request.traceId);
        reply.header("cache-control", "no-store");
        return ok(request.traceId, data);
      },
    );
  };
}
