import { createHash } from "node:crypto";
import { LlmTask } from "@ai-care/contracts";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { schema } from "./db/index.js";
import type { Logger } from "./logger.js";
import type { SendOpsAlert } from "./ops-alert/send.js";

// LLM 모델 별칭의 허용 목록·처음 값·저장된 값 (명세 02 F-ADM-04, 01장 5, 06장 3-10, 07장 4-8, 부록 B 283~289·317번, 이슈 #417).
// - 앱은 별칭만 압니다. 별칭을 실제 모델·주소·키로 잇는 것은 인프라의 LiteLLM 설정입니다(결정 002). 이 파일은 주소·키를 읽지 않습니다.
// - 허용 목록과 처음 값은 환경변수입니다(`config/detection.yaml`에 두지 않음, 부록 B 284번).
// - 이 파일은 LLM을 부르지 않습니다(LLM 호출 코드 `documents/llm.ts`를 가져오지 않음). 관리자 API(`backend/api/src/settings`)도 쓰기 때문입니다.
//   요청에 별칭을 싣는 감싸개는 `documents/llm-aliases.ts`에 있습니다.

/** 별칭의 글자: 영문·숫자·`:` `_` `.` `-`, 47자까지(부록 B 317번, 12/13 사용자 결정). DB 제약(`llm_model_settings_model_alias_check`)과 같습니다. */
export const LLM_MODEL_ALIAS_PATTERN = /^[A-Za-z0-9:_.-]{1,47}$/;

/** 허용 목록의 잘못된 별칭을 뺐을 때의 운영 알림 사유 코드 `[제안]`. 종류는 기존 `CONFIG_INVALID`를 씁니다(PR 본문). */
export const LLM_ALLOWED_MODELS_INVALID_REASON = "LLM_ALLOWED_MODELS_INVALID";
/** 저장된 별칭이 허용 목록에 없어 처음 값으로 불렀을 때의 운영 알림 사유 코드 `[제안]` */
export const LLM_MODEL_NOT_ALLOWED_REASON = "LLM_MODEL_NOT_ALLOWED";

/** 환경변수에서 읽은 별칭 설정. 기동 때 한 번 읽습니다. */
export interface LlmModelEnv {
  /** 관리자가 고를 수 있는 별칭(`LLM_ALLOWED_MODELS`). 비어 있으면 처음 값들입니다. 글자 규칙에 맞지 않는 별칭은 빠져 있습니다. */
  allowedModels: string[];
  /** 작업마다의 처음 값. `CHAT`은 `LLM_CHAT_MODEL`(비어 있으면 `LLM_MODEL`), 나머지는 `LLM_MODEL`입니다. */
  defaults: Record<LlmTask, string>;
  /** `LLM_ALLOWED_MODELS`와 처음 값 가운데 글자 규칙에 맞지 않아 고를 수 있는 목록에서 뺀 별칭 수. 별칭 자체는 담지 않습니다(로그·알림에 내지 않으려고). */
  rejectedCount: number;
  /** 뺀 별칭이 있을 때 `LLM_ALLOWED_MODELS`·처음 값의 지문(SHA-256 앞 16자리). 운영 알림의 구분 값에 씁니다. 없으면 `null`. */
  rejectedFingerprint: string | null;
}

/**
 * 환경변수로 별칭 설정을 만듭니다.
 * 처음 값은 `LLM_MODEL`이고, 비어 있으면 가짜 구현(`LLM_PROVIDER=mock`)일 때만 `mock`(가짜 구현의 모델 이름)입니다.
 * 처음 값이 없으면(LLM이 꺼짐) `null`이고, 부르는 쪽은 별칭 API를 열지 않습니다.
 */
export function readLlmModelEnv(env: NodeJS.ProcessEnv): LlmModelEnv | null {
  const provider = env.LLM_PROVIDER?.trim() ?? "";
  const model = env.LLM_MODEL?.trim() || (provider === "mock" ? "mock" : "");
  if (model === "") return null;
  const chat = env.LLM_CHAT_MODEL?.trim() || model;
  const defaults: Record<LlmTask, string> = { DOCUMENT_EXTRACT: model, DAILY_REPORT: model, CHAT: chat };

  const raw = env.LLM_ALLOWED_MODELS ?? "";
  const listed = [...new Set(raw.split(",").map((alias) => alias.trim()).filter((alias) => alias !== ""))];
  const valid = listed.filter((alias) => LLM_MODEL_ALIAS_PATTERN.test(alias));
  // 처음 값도 같은 글자 규칙을 봅니다(부록 B 317번). 규칙 밖의 처음 값은 그대로 부르지만 고를 수 있는 목록에는 넣지 않습니다
  // (넣으면 저장할 때 DB 제약에 걸림). 처음 값으로 돌리기는 `modelAlias: null`이라 목록과 상관없이 됩니다. 같은 알림으로 한 번 알립니다(PR 본문).
  const invalidDefaults = [...new Set([model, chat])].filter((alias) => !LLM_MODEL_ALIAS_PATTERN.test(alias));
  const rejectedCount = listed.length - valid.length + invalidDefaults.length;
  // 비어 있으면(잘못된 별칭만 있어 모두 빠진 경우도) 처음 값들만 고를 수 있습니다(01장 5, 부록 B 284번).
  const allowedModels = valid.length > 0 ? valid : [...new Set([model, chat])].filter((alias) => LLM_MODEL_ALIAS_PATTERN.test(alias));
  return {
    allowedModels,
    defaults,
    rejectedCount,
    // 처음 값이 잘못이면 그 값도 지문에 넣어 값이 바뀌면 다시 알립니다.
    rejectedFingerprint: rejectedCount > 0 ? createHash("sha256").update([raw, model, chat].join("\n")).digest("hex").slice(0, 16) : null,
  };
}

/**
 * 허용 목록에서 잘못된 별칭을 뺐으면 경고 로그와 운영 알림을 한 번 남깁니다(12/13 사용자 결정, #417). 서버는 멈추지 않습니다.
 * 알림 종류는 `CONFIG_INVALID`, 사유 `LLM_ALLOWED_MODELS_INVALID`, 구분 값은 `llm-allowed-models:{지문}`입니다.
 * 잘못된 별칭은 64자를 넘을 수 있어 구분 값에 그대로 넣지 않고 `LLM_ALLOWED_MODELS` 값의 지문을 씁니다. 값이 같으면 api·워커가 몇 번 켜져도 한 번, 값이 바뀌면 다시 갑니다.
 * 로그·알림에는 별칭을 싣지 않고 키 이름과 수만 남깁니다. 던지지 않습니다.
 */
export async function alertRejectedAllowedModels(models: LlmModelEnv, deps: { sendOpsAlert: SendOpsAlert; logger: Logger }): Promise<void> {
  if (models.rejectedCount === 0 || models.rejectedFingerprint === null) return;
  deps.logger.warn("LLM 허용 목록이나 처음 값에 글자 규칙에 맞지 않는 별칭이 있어 고를 수 있는 목록에서 빼고 켬", { key: "LLM_ALLOWED_MODELS", count: models.rejectedCount });
  try {
    await deps.sendOpsAlert({ kind: "CONFIG_INVALID", reason: LLM_ALLOWED_MODELS_INVALID_REASON, discriminator: `llm-allowed-models:${models.rejectedFingerprint}` });
  } catch {
    deps.logger.error("LLM 허용 목록 운영 알림을 보내지 못함", { key: "LLM_ALLOWED_MODELS" });
  }
}

/** 저장된 줄 하나 */
export interface StoredLlmModel {
  task: LlmTask;
  modelAlias: string;
  updatedAt: Date;
}

/** 지금 쓰는 별칭. 저장된 값이 없거나 허용 목록에서 빠졌으면 처음 값이고 `isDefault`가 참입니다. */
export interface EffectiveLlmModel {
  task: LlmTask;
  modelAlias: string;
  defaultModel: string;
  isDefault: boolean;
  /** 저장된 값이 있을 때의 바꾼 시각. 없으면 `null` */
  updatedAt: Date | null;
  /** 저장된 별칭이 허용 목록에 없어 처음 값으로 바꿨으면 그 별칭(운영 알림용). 아니면 `null` */
  fellBackFrom: string | null;
}

/**
 * 저장된 값과 허용 목록으로 지금 쓰는 별칭을 정합니다(06장 3-10).
 * `isDefault`는 "저장된 값이 없음"입니다(06장 3-10). 처음 값과 같은 별칭을 저장했어도 줄이 있으면 거짓이고, 나중에 처음 값(`LLM_MODEL`)이 바뀌어도 그 별칭을 씁니다.
 * 허용 목록에서 빠진 줄은 처음 값과 `isDefault: true`, `updatedAt: null`입니다(저장된 값을 쓰지 않으므로).
 */
export function effectiveLlmModel(models: LlmModelEnv, task: LlmTask, stored: StoredLlmModel | null): EffectiveLlmModel {
  const defaultModel = models.defaults[task];
  if (stored && !models.allowedModels.includes(stored.modelAlias)) {
    return { task, modelAlias: defaultModel, defaultModel, isDefault: true, updatedAt: null, fellBackFrom: stored.modelAlias };
  }
  return { task, modelAlias: stored?.modelAlias ?? defaultModel, defaultModel, isDefault: stored === null, updatedAt: stored?.updatedAt ?? null, fellBackFrom: null };
}

type Db = Pick<NodePgDatabase<typeof schema>, "select">;

/** 저장된 줄을 모두 읽습니다(작업마다 한 줄). */
export async function readStoredLlmModels(db: Db): Promise<Map<LlmTask, StoredLlmModel>> {
  const { llmModelSettings } = schema;
  const rows = await db.select({ task: llmModelSettings.task, modelAlias: llmModelSettings.modelAlias, updatedAt: llmModelSettings.updatedAt }).from(llmModelSettings);
  return new Map(rows.map((row) => [row.task, row]));
}

/** 작업 이름이 `LlmTask`인지. 아니면 `null` */
export function llmTaskOf(value: unknown): LlmTask | null {
  const parsed = LlmTask.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * 작업을 시작할 때 부를 별칭을 고릅니다(02 F-ADM-04 3·4번). 워커는 작업마다, 챗봇 API는 질문마다 부릅니다.
 * 저장된 별칭이 허용 목록에 없으면 처음 값을 돌려주고 운영 알림 `LLM_MODEL_FALLBACK`을 보냅니다. 중복 방지 키는
 * `OPS_ALERT:LLM_MODEL_FALLBACK:-:-:-:{작업}:{별칭}`이라 작업·별칭마다 한 번입니다(부록 B 287·317번).
 * DB를 읽지 못하면 처음 값으로 부르고 경고만 남깁니다. 보고서·추출이 별칭 때문에 멈추지 않게 하려는 것입니다(PR 본문).
 */
export function createLlmModelPicker(deps: { db: Db; models: LlmModelEnv; sendOpsAlert: SendOpsAlert; logger: Logger }): (task: LlmTask) => Promise<string> {
  const { models, logger } = deps;
  return async function pick(task) {
    let stored: StoredLlmModel | null;
    try {
      stored = (await readStoredLlmModels(deps.db)).get(task) ?? null;
    } catch {
      logger.warn("저장된 LLM 모델 별칭을 읽지 못해 처음 값으로 부름", { task });
      return models.defaults[task];
    }
    const effective = effectiveLlmModel(models, task, stored);
    if (effective.fellBackFrom !== null) {
      logger.warn("저장된 LLM 모델 별칭이 허용 목록에 없어 처음 값으로 부름", { task, key: "LLM_ALLOWED_MODELS" });
      try {
        await deps.sendOpsAlert({ kind: "LLM_MODEL_FALLBACK", reason: LLM_MODEL_NOT_ALLOWED_REASON, discriminator: `${task}:${effective.fellBackFrom}` });
      } catch {
        logger.error("LLM 모델 대체 운영 알림을 보내지 못함", { task });
      }
    }
    return effective.modelAlias;
  };
}
