import { ok } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createFallSensitivityService } from "./fall-sensitivity.service.js";
import { createSettingsService, type SettingsDeps } from "./settings.service.js";

// 관리자 설정 (명세 02 F-ADM-04, 06장 2-6). 모두 관리자만 부릅니다.
// - `GET /api/v1/settings/detection` (06장 2-6, #198): 현재 프로필과 그 값을 읽기 전용으로. 고른 낙상 감지 민감도 묶음을 덮은 값입니다(#673).
// - `GET`·`PUT /api/v1/settings/fall-sensitivity` (06장 3-12, 부록 B 327번, #673): 낙상 감지 민감도 묶음 하나를 고르는 경로입니다.
//   관리자가 바꿀 수 있는 것은 묶음 이름뿐이고, 그 밖의 설정값과 묶음의 값은 Git의 `config/detection.yaml`에서만 바꿉니다.
//   `/settings/detection`을 바꾸는 경로(POST·PUT·PATCH·DELETE)는 두지 않습니다.

export type SettingsRoutesDeps = SettingsDeps & { jwtSecret: string };

export function settingsRoutes(deps: SettingsRoutesDeps) {
  const guard = createAccessGuard(deps);
  const service = createSettingsService(deps);
  const fallSensitivity = createFallSensitivityService(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.get(
      "/settings/detection",
      {
        schema: {
          tags: ["settings"],
          summary: "현재 프로필(operation·demo)과 그 프로필에 고른 낙상 감지 민감도 묶음을 덮은 설정값. 관리자만, 읽기 전용. 조회는 감사 로그 ADMIN_SETTINGS_VIEWED로 남김",
        },
        preHandler: guard({ roles: ["ADMIN"] }),
      },
      async (request, reply) => {
        const data = await service.view(requireAuthUser(request), request.traceId);
        reply.header("cache-control", "no-store");
        return ok(request.traceId, data);
      },
    );

    app.get(
      "/settings/fall-sensitivity",
      {
        schema: {
          tags: ["settings"],
          summary: "낙상 감지 민감도의 지금 묶음(sit·high·normal·low)과 묶음별 값. 관리자만. 조회는 감사 로그 ADMIN_SETTINGS_VIEWED로 남김",
        },
        preHandler: guard({ roles: ["ADMIN"] }),
      },
      async (request, reply) => {
        const data = await fallSensitivity.view(requireAuthUser(request), request.traceId);
        reply.header("cache-control", "no-store");
        return ok(request.traceId, data);
      },
    );

    // 본문은 서비스가 검사합니다: 네 묶음이 아닌 문자열은 `FALL_SENSITIVITY_NOT_ALLOWED`, 그 밖의 형식 오류는 `VALIDATION_FAILED`(06장 3-12).
    app.put(
      "/settings/fall-sensitivity",
      {
        schema: {
          tags: ["settings"],
          summary:
            "낙상 감지 민감도 묶음 바꾸기. 요청 { preset }. 관리자만. 묶음 저장·설정 버전 보관·감사 로그 ADMIN_FALL_SENSITIVITY_CHANGED가 한 트랜잭션. 네 묶음이 아니면 400 FALL_SENSITIVITY_NOT_ALLOWED",
        },
        preHandler: guard({ roles: ["ADMIN"] }),
      },
      async (request, reply) => {
        const data = await fallSensitivity.update(requireAuthUser(request), request.body, request.traceId);
        reply.header("cache-control", "no-store");
        return ok(request.traceId, data);
      },
    );
  };
}
