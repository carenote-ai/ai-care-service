import type { LlmTask as SettingLlmTask } from "@ai-care/contracts";
import { z } from "zod";
import { NOOP_GUARDRAIL, withGuardrail, type LlmGuardrail } from "./guardrail.js";
import { withLlmMetrics } from "./llm-metrics.js";

// LLM 호출 (결정 002, 이슈 #152 중간발표 범위 5번). 코드는 두 가지뿐입니다.
//  - OpenAI 형식 클라이언트 하나: LiteLLM 프록시든 로컬 Ollama(OpenAI 호환 주소)든 같은 코드로 부르고 환경변수만 다릅니다.
//  - 가짜 구현(`LLM_PROVIDER=mock`): 규칙으로 답하는 시험·개발용입니다.
// 제공자별 분기는 만들지 않습니다. 프롬프트·응답 본문은 로그에 남기지 않습니다(가이드 4).

/**
 * 어떤 일을 시키는지. 가짜 구현이 일에 맞는 답을 고르고, 관리자가 고른 별칭(#417)을 찾는 데 씁니다. 서버로는 보내지 않습니다.
 * contracts `LlmTask`(관리자가 별칭을 고르는 단위)보다 잘게 나뉩니다. 어느 줄의 별칭을 쓰는지는 `settingTaskOf`입니다.
 */
export type LlmTask = "DOCUMENT_EXTRACT" | "DAILY_REPORT" | "INCIDENT_REPORT" | "REPORT_REJECTION" | "CHAT";

/**
 * 관리자가 별칭을 고르는 작업(contracts `LlmTask`, 02 F-ADM-04)으로 바꿉니다.
 * 사건 보고서(`INCIDENT_REPORT`)와 보고서 반려 분석(`REPORT_REJECTION`)은 같은 보고서 경로(`report` 별칭, 부록 B 290번)라 "보고서 생성"(`DAILY_REPORT`)의 별칭을 씁니다.
 * 명세의 작업 표에 이 둘이 따로 없어 정한 값입니다 `[제안]`(PR 본문).
 */
export function settingTaskOf(task: LlmTask): SettingLlmTask {
  switch (task) {
    case "DOCUMENT_EXTRACT":
      return "DOCUMENT_EXTRACT";
    case "CHAT":
      return "CHAT";
    case "DAILY_REPORT":
    case "INCIDENT_REPORT":
    case "REPORT_REJECTION":
      return "DAILY_REPORT";
  }
}

export interface LlmRequest {
  task: LlmTask;
  system: string;
  user: string;
  /**
   * 이번 요청의 모델 별칭(F-ADM-04, #417). 관리자가 작업마다 고른 별칭을 `withLlmModelAliases`가 싣습니다.
   * 없으면 클라이언트를 만들 때의 모델(`LLM_MODEL`)입니다. 가짜 구현은 보지 않습니다.
   */
  model?: string;
}

/** 한 번의 호출 결과. */
export interface LlmCompletion {
  /** 응답 글자(JSON 문자열) */
  content: string;
  /**
   * 실제로 답한 모델 이름. LiteLLM 별칭 하나가 vLLM·Bedrock 등으로 바뀌어 가므로(결정 002) 응답 헤더 `x-litellm-model-name`을 씁니다.
   * 응답 본문의 `model`은 별칭(`report`) 그대로라 쓰지 않습니다(`infra/SPEC-llm.md`, 이슈 #412).
   * 헤더가 없거나 비어 있으면(가짜 구현·Ollama) 설정값(`modelName`)입니다.
   */
  model: string;
}

export interface LlmClient {
  /**
   * 설정한 모델 이름(`LLM_MODEL`). 응답을 받지 못해 실제로 답한 모델을 모를 때만
   * `documents.model_name`·`reports.model_name`에 남깁니다(이슈 #412).
   */
  readonly modelName: string;
  /** 응답 글자와 실제로 답한 모델을 돌려줍니다. 시간 안에 못 받거나 오류면 `LlmError`를 던집니다. */
  complete(request: LlmRequest): Promise<LlmCompletion>;
}

/**
 * 오류의 종류만 담습니다. 응답 본문과 주소는 적지 않습니다.
 * `model`은 응답은 받았는데 내용이 비어 실패(`EMPTY`)했을 때 헤더에 있던 실제로 답한 모델입니다(이슈 #435). 없으면 싣지 않습니다.
 */
export class LlmError extends Error {
  readonly model?: string;
  constructor(
    readonly kind: "TIMEOUT" | "HTTP" | "NETWORK" | "EMPTY" | "GUARDRAIL",
    model?: string,
  ) {
    super(kind);
    this.name = "LlmError";
    if (model !== undefined && model !== "") {
      this.model = model;
    }
  }
}

export interface OpenAiLlmOptions {
  /** 예: `http://localhost:11434/v1` (Ollama), LiteLLM 프록시 주소. 끝의 `/chat/completions`는 이 코드가 붙입니다. */
  baseUrl: string;
  model: string;
  /** LiteLLM 등이 요구할 때만. 로컬 Ollama는 없어도 됩니다. */
  apiKey?: string;
  /** `report.llm_timeout_sec` */
  timeoutSec: number;
  fetchImpl?: typeof fetch;
}

/** LiteLLM이 실제로 답한 모델(예: `bedrock/apac.amazon.nova-lite-v1:0`)을 싣는 응답 헤더(이슈 #412). */
export const LITELLM_MODEL_HEADER = "x-litellm-model-name";

const completionSchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }) })).min(1),
});

export function createOpenAiLlm(options: OpenAiLlmOptions): LlmClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  return {
    modelName: options.model,
    async complete(request) {
      // 요청에 별칭이 실려 있으면 그 별칭으로 부릅니다(#417). 주소(`baseUrl`)는 그대로 LiteLLM 한 곳입니다(부록 B 289번).
      const model = request.model?.trim() || options.model;
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}) },
          body: JSON.stringify({
            model,
            temperature: 0,
            stream: false,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: request.system },
              { role: "user", content: request.user },
            ],
          }),
          signal: AbortSignal.timeout(options.timeoutSec * 1000),
        });
      } catch (error) {
        const name = error instanceof Error ? error.name : "";
        throw new LlmError(name === "TimeoutError" || name === "AbortError" ? "TIMEOUT" : "NETWORK");
      }
      if (!response.ok) {
        throw new LlmError("HTTP");
      }
      // 본문의 `model`은 LiteLLM 별칭 그대로라 보지 않습니다. 헤더가 없으면(Ollama 등) 설정값입니다.
      const answered = response.headers.get(LITELLM_MODEL_HEADER)?.trim() ?? "";
      const parsed = completionSchema.safeParse(await response.json().catch(() => null));
      const content = parsed.success ? parsed.data.choices[0]?.message.content : null;
      if (!content || content.trim() === "") {
        // 응답은 받았으므로 헤더의 실제 모델을 오류에 실어 FAILED 기록에 남기게 합니다(이슈 #435).
        throw new LlmError("EMPTY", answered);
      }
      return { content, model: answered === "" ? model : answered };
    },
  };
}

/** 가짜 구현. `responders`에 일별로 답하는 함수를 넣습니다. 없는 일은 `EMPTY`로 실패합니다. */
export function createMockLlm(responders: Partial<Record<LlmTask, (request: LlmRequest) => string>>, modelName = "mock"): LlmClient {
  return {
    modelName,
    async complete(request) {
      const respond = responders[request.task];
      if (!respond) {
        throw new LlmError("EMPTY");
      }
      return { content: respond(request), model: modelName };
    },
  };
}

/** 모든 일에서 실패하는 클라이언트(시험용). */
export function createFailingLlm(): LlmClient {
  return {
    modelName: "failing",
    async complete() {
      throw new LlmError("NETWORK");
    },
  };
}

const envSchema = z.object({
  LLM_PROVIDER: z.string().optional(),
  LLM_BASE_URL: z.string().optional(),
  LLM_MODEL: z.string().optional(),
  LLM_API_KEY: z.string().optional(),
});

/**
 * 환경변수로 클라이언트를 고릅니다. 모든 요청과 응답은 가드레일 훅(`guardrail`, 지금은 빈 훅)을 지납니다.
 * `LLM_PROVIDER`가 `mock`이면 가짜 구현, 비어 있으면 `null`(LLM 꺼짐 → 추출은 `FAILED`와 원문 텍스트로 끝남),
 * 그 밖의 값(`ollama`, `litellm` 등)은 모두 OpenAI 형식 클라이언트이고 `LLM_BASE_URL`·`LLM_MODEL`이 있어야 합니다.
 * 값이 모자라면 `null`로 두어 LLM이 꺼진 것으로 다룹니다(서버가 못 켜지는 것보다 직접 입력으로 이어지는 편이 낫습니다).
 */
export function createLlmFromEnv(
  source: NodeJS.ProcessEnv,
  options: { timeoutSec: number; mockResponders: Partial<Record<LlmTask, (request: LlmRequest) => string>>; guardrail?: LlmGuardrail },
): LlmClient | null {
  const llm = selectLlm(source, options);
  // 호출 시간·실패 수 지표(F-OPS-02, #168)는 가드레일까지 포함한 바깥에서 잽니다.
  return llm && withLlmMetrics(withGuardrail(llm, options.guardrail ?? NOOP_GUARDRAIL));
}

function selectLlm(source: NodeJS.ProcessEnv, options: Parameters<typeof createLlmFromEnv>[1]): LlmClient | null {
  const env = envSchema.parse(source);
  const provider = env.LLM_PROVIDER?.trim() ?? "";
  if (provider === "") {
    return null;
  }
  if (provider === "mock") {
    return createMockLlm(options.mockResponders);
  }
  if (!env.LLM_BASE_URL?.trim() || !env.LLM_MODEL?.trim()) {
    return null;
  }
  return createOpenAiLlm({
    baseUrl: env.LLM_BASE_URL.trim(),
    model: env.LLM_MODEL.trim(),
    timeoutSec: options.timeoutSec,
    ...(env.LLM_API_KEY?.trim() ? { apiKey: env.LLM_API_KEY.trim() } : {}),
  });
}
