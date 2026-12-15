import type { LlmClient, LlmCompletion, LlmRequest } from "./llm.js";

// 보안 파트의 가드레일을 끼우는 자리 (명세 04 F-RPT-02, SR-03·SR-07). 입력의 인젝션 패턴 점검은 `beforeRequest`, 출력의 민감정보 마스킹은 `afterResponse`에 넣습니다.
// 훅의 내용은 **보안 확인 전**이라 지금은 아무것도 바꾸지 않는 빈 훅(`NOOP_GUARDRAIL`)만 씁니다.

export interface LlmGuardrail {
  /** LLM에 보내기 직전의 요청(이미 가명 처리됨). 바꾼 요청을 돌려주거나, 막으려면 던집니다(호출 실패로 다룹니다). */
  beforeRequest(request: LlmRequest): LlmRequest | Promise<LlmRequest>;
  /** 받은 직후의 응답(아직 가명). 바꾼 응답을 돌려주거나, 막으려면 던집니다. */
  afterResponse(request: LlmRequest, completion: LlmCompletion): LlmCompletion | Promise<LlmCompletion>;
}

export const NOOP_GUARDRAIL: LlmGuardrail = {
  beforeRequest: (request) => request,
  afterResponse: (_request, completion) => completion,
};

export function withGuardrail(llm: LlmClient, guardrail: LlmGuardrail): LlmClient {
  return {
    modelName: llm.modelName,
    async complete(request) {
      const checked = await guardrail.beforeRequest(request);
      return guardrail.afterResponse(checked, await llm.complete(checked));
    },
  };
}
