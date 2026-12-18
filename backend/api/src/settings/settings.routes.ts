import { ok, type LlmModelEnv } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createFallSensitivityService } from "./fall-sensitivity.service.js";
import { createLlmModelsService } from "./llm-models.service.js";
import { createSettingsService, type SettingsDeps } from "./settings.service.js";

// 관리자 설정 (명세 02 F-ADM-04, 06장 2-6). 모두 관리자만 부릅니다.
// - `GET /api/v1/settings/detection` (06장 2-6, #198): 현재 프로필과 그 값을 읽기 전용으로. 고른 낙상 감지 민감도 묶음을 덮은 값입니다(#673).
// - `GET`·`PUT /api/v1/settings/fall-sensitivity` (06장 3-12, 부록 B 327번, #673): 낙상 감지 민감도 묶음 하나를 고르는 경로입니다.
//   관리자가 바꿀 수 있는 것은 묶음 이름뿐이고, 그 밖의 설정값과 묶음의 값은 Git의 `config/detection.yaml`에서만 바꿉니다.
//   `/settings/detection`을 바꾸는 경로(POST·PUT·PATCH·DELETE)는 두지 않습니다.
// - `GET /api/v1/settings/llm-models`, `PUT /api/v1/settings/llm-models/{task}` (06장 3-10, 부록 B 283~288번, #417): 작업마다 LLM 모델 별칭을 고릅니다.
//   허용 목록과 처음 값(`llmModels`)이 없으면(LLM이 꺼진 환경) 이 두 경로를 등록하지 않습니다.

export type SettingsRoutesDeps = SettingsDeps & {
  jwtSecret: string;
  /** 기동 때 환경변수에서 읽은 LLM 모델 별칭의 허용 목록과 처음 값(`readLlmModelEnv`). `null`·없음이면 별칭 경로를 열지 않습니다. */
  llmModels?: LlmModelEnv | null;
};

export function settingsRoutes(deps: SettingsRoutesDeps) {
  const guard = createAccessGuard(deps);
  const service = createSettingsService(deps);
  const fallSensitivity = createFallSensitivityService(deps);
  const llmModels = deps.llmModels ? createLlmModelsService({ db: deps.db, models: deps.llmModels }) : null;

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

    if (llmModels) {
      app.get(
        "/settings/llm-models",
        {
          schema: {
            tags: ["settings"],
            summary: "작업(문서 추출·보고서 생성·보고서 챗봇)마다 지금 쓰는 LLM 모델 별칭과 허용 목록. 관리자만. 별칭만 싣고 주소·키는 싣지 않음. 조회는 감사 로그 ADMIN_SETTINGS_VIEWED로 남김",
          },
          preHandler: guard({ roles: ["ADMIN"] }),
        },
        async (request, reply) => {
          const data = await llmModels.view(requireAuthUser(request), request.traceId);
          reply.header("cache-control", "no-store");
          return ok(request.traceId, data);
        },
      );

      // `{task}`와 본문은 서비스가 검사합니다: `LlmTask`가 아니거나 형식이 틀리면 `VALIDATION_FAILED`, 허용 목록에 없는 별칭은 `LLM_MODEL_NOT_ALLOWED`(06장 3-10).
      app.put(
        "/settings/llm-models/:task",
        {
          schema: {
            tags: ["settings"],
            summary:
              "작업 하나의 LLM 모델 별칭 바꾸기. 요청 { modelAlias }(null이면 처음 값으로). 관리자만. 저장과 감사 로그 ADMIN_LLM_MODEL_CHANGED가 한 트랜잭션. 허용 목록에 없으면 400 LLM_MODEL_NOT_ALLOWED. 다음 작업부터 적용",
          },
          preHandler: guard({ roles: ["ADMIN"] }),
        },
        async (request, reply) => {
          const data = await llmModels.update(requireAuthUser(request), (request.params as { task?: unknown }).task, request.body, request.traceId);
          reply.header("cache-control", "no-store");
          return ok(request.traceId, data);
        },
      );
    }
  };
}
