import { createLlmFromEnv, type LlmClient, type LlmRequest } from "@ai-care/shared/documents";

// 챗봇 LLM 클라이언트 (명세 08 F-CHAT-03 2번). 보고서 큐 워커와 같은 공통 함수(#115)로 만들고, 모델 별칭만 다릅니다.
// 모델: `LLM_CHAT_MODEL`(운영 `chat`), 비어 있으면 `LLM_MODEL`(명세 02 F-OPS-01·F-ADM-04 표, v0.19 `[제안]`, 부록 B 284번).
// 운영은 `LLM_CHAT_MODEL=chat`을 넣어야 챗봇이 보고서용 별칭(`report`, GPU)으로 가지 않습니다(08 F-CHAT-03 2번). 관리자가 `CHAT`에 고른 별칭(F-ADM-04)은 #417이 만들면 그 값을 먼저 씁니다.

export function createChatLlmFromEnv(env: NodeJS.ProcessEnv, options: { timeoutSec: number }): LlmClient | null {
  const chatModel = env.LLM_CHAT_MODEL?.trim();
  return createLlmFromEnv(chatModel ? { ...env, LLM_MODEL: chatModel } : env, { timeoutSec: options.timeoutSec, mockResponders: { CHAT: mockChatResponder } });
}

/** `LLM_PROVIDER=mock`일 때의 답: 첫 조각의 첫 줄을 그대로 옮깁니다(개발·시연용). */
export function mockChatResponder(request: LlmRequest): string {
  const first = /<조각 id="([^"]+)">\n([^\n]*)/.exec(request.user);
  if (!first) return JSON.stringify({ sentences: [{ text: "보고서에서 찾을 수 없습니다", chunkIds: [] }] });
  return JSON.stringify({ sentences: [{ text: first[2], chunkIds: [first[1]] }] });
}
