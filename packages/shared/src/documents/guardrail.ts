import type { LlmClient, LlmCompletion, LlmRequest } from "./llm.js";

// 보안 파트의 가드레일을 끼우는 자리 (명세 04 F-RPT-02, SR-03·SR-07). 입력의 인젝션 패턴 점검은 `beforeRequest`, 출력의 민감정보 마스킹은 `afterResponse`에 넣습니다.
// 보고서 큐 워커와 챗봇은 규칙 기반 가드레일(`rule-guardrail.ts`, 보안 12/21)을 끼웁니다. 빈 훅(`NOOP_GUARDRAIL`)은 시험과 따로 넘기지 않은 곳의 기본값입니다.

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
