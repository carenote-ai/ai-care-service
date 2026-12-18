import { AdminLlmModelChangedDetail, LlmModelSettingsResponse, LlmModelTaskSetting, LlmModelUpdateRequest, LlmTask } from "@ai-care/contracts";
import { appErrorOf, createAuditLog, effectiveLlmModel, llmTaskOf, readStoredLlmModels, type EffectiveLlmModel, type LlmModelEnv } from "@ai-care/shared";
import { createAuditStore, schema } from "@ai-care/shared/db";
import { eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AuthUser } from "../auth/access.js";

// LLM 모델 별칭 고르기 `GET /settings/llm-models`, `PUT /settings/llm-models/{task}` (명세 02 F-ADM-04, 06장 3-10, 07장 4-8, 부록 B 283~288·317번, 이슈 #417).
// - 관리자는 작업(`LlmTask`)마다 허용 목록(`LLM_ALLOWED_MODELS`)의 별칭 하나를 고릅니다. 별칭만 다루고 모델의 주소·키·실제 모델 ID는 읽지도 돌려주지도 않습니다.
// - 저장은 한 트랜잭션입니다: `llm_model_settings`의 그 작업 줄을 쓰거나(`modelAlias: null`이면 지우고) 감사 로그 `ADMIN_LLM_MODEL_CHANGED`를 남깁니다.
//   감사 로그를 저장하지 못하면 별칭도 바뀌지 않습니다.
// - 워커는 작업을 시작할 때, 챗봇 API는 질문마다 이 줄을 읽습니다(`createLlmModelPicker`). 이미 만든 추출·보고서는 다시 만들지 않습니다.
// - 이 파일은 LLM을 부르지 않습니다(LLM 호출 코드는 정기 워커와 챗봇 모듈에만, `reports/llm-import-rule.test.ts`).

type Db = NodePgDatabase<typeof schema>;
const { llmModelSettings } = schema;

export interface LlmModelsDeps {
  db: Db;
  /** 기동 때 환경변수에서 읽은 허용 목록과 처음 값(`readLlmModelEnv`) */
  models: LlmModelEnv;
}

/** 응답의 한 줄. 계약으로 검사하고, 계약에 있는 칸만 담습니다. */
function taskSettingOf(effective: EffectiveLlmModel): LlmModelTaskSetting {
  const parsed = LlmModelTaskSetting.parse({
    task: effective.task,
    modelAlias: effective.modelAlias,
    defaultModel: effective.defaultModel,
    isDefault: effective.isDefault,
    updatedAt: effective.updatedAt?.toISOString() ?? null,
  });
  return { task: parsed.task, modelAlias: parsed.modelAlias, defaultModel: parsed.defaultModel, isDefault: parsed.isDefault, updatedAt: parsed.updatedAt };
}

/** `GET`의 `data`. `tasks`는 `LlmTask`의 값마다 한 줄이고 순서는 enum 순서입니다. */
export function llmModelSettingsOf(models: LlmModelEnv, stored: Awaited<ReturnType<typeof readStoredLlmModels>>): LlmModelSettingsResponse {
  const tasks = LlmTask.options.map((task) => taskSettingOf(effectiveLlmModel(models, task, stored.get(task) ?? null)));
  const parsed = LlmModelSettingsResponse.parse({ allowedModels: models.allowedModels, tasks });
  return { allowedModels: parsed.allowedModels, tasks };
}

export interface LlmModelsService {
  view(user: AuthUser, traceId: string): Promise<LlmModelSettingsResponse>;
  update(user: AuthUser, task: unknown, body: unknown, traceId: string): Promise<LlmModelTaskSetting>;
}

export function createLlmModelsService(deps: LlmModelsDeps): LlmModelsService {
  const { db, models } = deps;
  // 기동 때 계약과 맞는지 한 번 봅니다(처음 값이 비어 요청마다 500이 나지 않게 켜질 때 드러냄).
  llmModelSettingsOf(models, new Map());

  // 라우터의 역할 확인에 더해 서비스 계층에서도 확인합니다. 관리자가 아니면 감사 로그도 남기지 않습니다.
  const requireAdmin = (user: AuthUser) => {
    if (user.role !== "ADMIN") throw appErrorOf("AUTH_ROLE_FORBIDDEN");
  };

  return {
    async view(user, traceId) {
      requireAdmin(user);
      const data = llmModelSettingsOf(models, await readStoredLlmModels(db));
      // `GET /settings/detection`과 같이 조회를 남깁니다(F-OPS-05, 부록 B 288번). 별칭은 남기지 않습니다.
      await createAuditLog({ store: createAuditStore(db) }).record({
        action: "ADMIN_SETTINGS_VIEWED",
        actor: { type: "USER", id: user.userId },
        result: "SUCCESS",
        detail: { view: "LLM_MODELS" },
        traceId,
      });
      return data;
    },

    async update(user, taskParam, body, traceId) {
      requireAdmin(user);
      // `{task}`가 `LlmTask`가 아니거나 본문 형식이 틀리면 400 `VALIDATION_FAILED`(06장 3-10).
      const task = llmTaskOf(taskParam);
      const parsed = LlmModelUpdateRequest.safeParse(body);
      if (task === null || !parsed.success) {
        throw appErrorOf("VALIDATION_FAILED");
      }
      const alias = parsed.data.modelAlias;
      // 허용 목록에 없는 별칭은 400 `LLM_MODEL_NOT_ALLOWED`(부록 B 287번). 처음 값으로 돌리기는 `null`로 합니다.
      if (alias !== null && !models.allowedModels.includes(alias)) {
        throw appErrorOf("LLM_MODEL_NOT_ALLOWED");
      }
      const saved = await db.transaction(async (tx) => {
        // 그 작업 줄을 잠가 동시에 저장해도 이전 별칭이 어긋나지 않게 합니다. 줄이 없으면 처음 값이 이전 별칭입니다.
        const [locked] = await tx
          .select({ task: llmModelSettings.task, modelAlias: llmModelSettings.modelAlias, updatedAt: llmModelSettings.updatedAt })
          .from(llmModelSettings)
          .where(eq(llmModelSettings.task, task))
          .for("update");
        const previousModel = effectiveLlmModel(models, task, locked ?? null).modelAlias;
        let row: { task: LlmTask; modelAlias: string; updatedAt: Date } | null = null;
        if (alias === null) {
          await tx.delete(llmModelSettings).where(eq(llmModelSettings.task, task));
        } else {
          const [upserted] = await tx
            .insert(llmModelSettings)
            .values({ task, modelAlias: alias, updatedBy: user.userId })
            .onConflictDoUpdate({ target: llmModelSettings.task, set: { modelAlias: alias, updatedBy: user.userId, updatedAt: sql`now()` } })
            .returning({ task: llmModelSettings.task, modelAlias: llmModelSettings.modelAlias, updatedAt: llmModelSettings.updatedAt });
          row = upserted!;
        }
        const effective = effectiveLlmModel(models, task, row);
        // 대상 ID는 `null`이고 작업은 `detail.task`에만 싣습니다(부록 B 317번). `newModel`은 `null`로 되돌렸으면 처음 값입니다.
        const detail = AdminLlmModelChangedDetail.parse({ task, previousModel, newModel: effective.modelAlias });
        await createAuditLog({ store: createAuditStore(tx) }).record({
          action: "ADMIN_LLM_MODEL_CHANGED",
          actor: { type: "USER", id: user.userId },
          result: "SUCCESS",
          detail,
          traceId,
        });
        return effective;
      });
      return taskSettingOf(saved);
    },
  };
}
