import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DAILY_REPORT_SYSTEM_PROMPT } from "../reports/prompt.js";
import { createFakeDeepseekFetch, deepseekResponse, DEEPSEEK_TEST_ENV } from "./deepseek-fake.js";
import { EXTRACTION_SYSTEM_PROMPT, extractWithRetry } from "./extraction.js";
import { createLlmFromEnv } from "./llm.js";
import { mockDocumentExtractResponder } from "./mock-extractor.js";

// DeepSeek 연결(보안 담당 제안, 12/9). 앱 코드는 OpenAI 형식 클라이언트 하나뿐이라 환경변수만으로 붙습니다(결정 002).
// 여기서는 실제 서버 없이 DeepSeek 공식 문서(https://api-docs.deepseek.com/)의 요청·응답 조건에 맞는지만 봅니다.

const EVAL = new URL("../../../../eval/", import.meta.url);
const options = { timeoutSec: 5, mockResponders: {} };

afterEach(() => {
  vi.unstubAllGlobals();
});

/** `createLlmFromEnv`는 `fetch`를 받지 않으므로 전역 `fetch`를 바꾼 뒤 만듭니다. */
function deepseekClient(respond: Parameters<typeof createFakeDeepseekFetch>[0]) {
  const fake = createFakeDeepseekFetch(respond);
  vi.stubGlobal("fetch", fake.fetch);
  const llm = createLlmFromEnv(DEEPSEEK_TEST_ENV, options);
  if (!llm) {
    throw new Error("DeepSeek 환경변수로 클라이언트가 만들어지지 않음");
  }
  return { llm, calls: fake.calls };
}

describe("DeepSeek 연결 (환경변수만)", () => {
  it("LLM_PROVIDER=deepseek는 OpenAI 형식 클라이언트이고 설정한 모델 이름을 쓴다", () => {
    expect(createLlmFromEnv(DEEPSEEK_TEST_ENV, options)?.modelName).toBe("deepseek-flash");
    // 키가 없어도 클라이언트는 만들어집니다(실제 호출은 401로 실패 → 추출 FAILED).
    expect(createLlmFromEnv({ ...DEEPSEEK_TEST_ENV, LLM_API_KEY: "" }, options)?.modelName).toBe("deepseek-flash");
  });

  it("공식 주소 뒤에 /chat/completions를 붙이고 Bearer 키·json_object·temperature 0으로 보낸다", async () => {
    const source = readFileSync(new URL("source/N01.txt", EVAL), "utf8");
    const { llm, calls } = deepseekClient(mockDocumentExtractResponder);
    const result = await extractWithRetry(llm, source);
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.deepseek.com/chat/completions");
    expect(calls[0]!.headers.authorization).toBe("Bearer test-key-not-real");
    const body = JSON.parse(calls[0]!.rawBody) as Record<string, unknown>;
    expect(body).toMatchObject({ model: "deepseek-flash", temperature: 0, stream: false, response_format: { type: "json_object" } });
    expect((body.messages as { role: string }[]).map((m) => m.role)).toEqual(["system", "user"]);
  });

  it("JSON Output 조건: 추출·보고서 시스템 프롬프트에 'json' 단어와 출력 JSON 예시가 있다", () => {
    for (const prompt of [EXTRACTION_SYSTEM_PROMPT, DAILY_REPORT_SYSTEM_PROMPT]) {
      expect(prompt).toMatch(/json/i);
      expect(prompt).toMatch(/\{"[a-zA-Z]+":/);
    }
  });

  it("공백뿐인 content·생각 모드의 null content는 빈 응답으로 보고 한 번 더 요청한다", async () => {
    const source = readFileSync(new URL("source/N01.txt", EVAL), "utf8");
    for (const first of [deepseekResponse("  \n "), deepseekResponse(null, { reasoning: "생각 중" })]) {
      const { llm, calls } = deepseekClient((request, index) => (index === 0 ? first.clone() : mockDocumentExtractResponder(request)));
      const result = await extractWithRetry(llm, source);
      expect(result.ok).toBe(true);
      expect(calls).toHaveLength(2);
      vi.unstubAllGlobals();
    }
  });

  it("생각 모드 응답(reasoning_content가 함께 옴)도 content만 읽는다", async () => {
    const source = readFileSync(new URL("source/N01.txt", EVAL), "utf8");
    const { llm } = deepseekClient((request) => deepseekResponse(mockDocumentExtractResponder(request), { reasoning: "{\"record\": 1}" }));
    const result = await extractWithRetry(llm, source);
    expect(result.ok).toBe(true);
  });

  it("401(키 오류)은 호출 실패로 끝나고 두 번까지만 부른다", async () => {
    const source = readFileSync(new URL("source/N01.txt", EVAL), "utf8");
    const { llm, calls } = deepseekClient(() => new Response(JSON.stringify({ error: { message: "Authentication Fails" } }), { status: 401 }));
    expect(await extractWithRetry(llm, source)).toMatchObject({ ok: false, reason: "LLM_ERROR" });
    expect(calls).toHaveLength(2);
  });
});
