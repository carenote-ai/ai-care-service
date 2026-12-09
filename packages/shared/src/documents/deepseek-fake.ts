import { EXTRACTION_SYSTEM_PROMPT } from "./extraction.js";
import type { LlmRequest } from "./llm.js";

// 시험 전용: DeepSeek API(OpenAI 형식, https://api-docs.deepseek.com/)를 흉내 내는 가짜 `fetch`.
// 실제 서버로 나가는 HTTP 본문을 그대로 모아 두어, 외부로 보내는 글에 등록 이름이 없는지 시험이 확인할 수 있게 합니다.
// 패키지 index에서 내보내지 않습니다.

export const DEEPSEEK_TEST_ENV = {
  LLM_PROVIDER: "deepseek",
  LLM_BASE_URL: "https://api.deepseek.com",
  LLM_MODEL: "deepseek-flash",
  LLM_API_KEY: "test-key-not-real",
} as const;

export interface CapturedCall {
  url: string;
  headers: Record<string, string>;
  /** 보낸 본문 문자열 그대로 */
  rawBody: string;
}

/** DeepSeek 응답 본문 모양. 생각 모드에서는 `reasoning_content`가 함께 오고, `content`가 비거나 공백만 올 수 있습니다(공식 문서 JSON Output 안내). */
export function deepseekResponse(content: string | null, options: { model?: string; reasoning?: string } = {}): Response {
  return new Response(
    JSON.stringify({
      id: "fake-id",
      object: "chat.completion",
      created: 1765238400,
      model: options.model ?? DEEPSEEK_TEST_ENV.LLM_MODEL,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content, ...(options.reasoning ? { reasoning_content: options.reasoning } : {}) },
          logprobs: null,
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      system_fingerprint: "fp_fake",
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

/**
 * 요청 본문의 메시지를 읽어 `respond`가 답을 만듭니다. 일(task)은 서버로 보내지 않으므로 시스템 프롬프트로 구분합니다.
 * 돌려준 값이 `Response`면 그대로, 문자열이면 DeepSeek 응답 본문으로 감쌉니다.
 */
export function createFakeDeepseekFetch(respond: (request: LlmRequest, callIndex: number) => string | Response): { fetch: typeof fetch; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const fake = async (url: string | URL | Request, init?: RequestInit) => {
    const rawBody = String(init?.body ?? "");
    calls.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) }, rawBody });
    const body = JSON.parse(rawBody) as { messages: { role: string; content: string }[] };
    const system = body.messages.find((m) => m.role === "system")?.content ?? "";
    const user = body.messages.find((m) => m.role === "user")?.content ?? "";
    const task = system === EXTRACTION_SYSTEM_PROMPT ? "DOCUMENT_EXTRACT" : "DAILY_REPORT";
    const answer = respond({ task, system, user }, calls.length - 1);
    return typeof answer === "string" ? deepseekResponse(answer) : answer;
  };
  return { fetch: fake as unknown as typeof fetch, calls };
}
