import { alertRejectedAllowedModels, createLlmModelPicker, readLlmModelEnv, type Logger, type SendOpsAlert } from "@ai-care/shared";
import { createLlmFromEnv, createRuleGuardrail, withLlmModelAliases, type LlmClient, type LlmGuardrail, type LlmRequest } from "@ai-care/shared/documents";

// 챗봇 LLM 클라이언트 (명세 08 F-CHAT-03 2번). 보고서 큐 워커와 같은 공통 함수(#115)로 만들고, 모델 별칭만 다릅니다.
// 모델: 관리자가 `CHAT`에 고른 별칭(02 F-ADM-04 3번, #417)을 질문마다 DB에서 읽어 씁니다. 저장된 값이 없거나 허용 목록에서 빠졌으면 처음 값
// `LLM_CHAT_MODEL`(운영 `chat`), 비어 있으면 `LLM_MODEL`입니다(명세 02 F-OPS-01·F-ADM-04 표, v0.19 `[제안]`, 부록 B 284·287번).
// 운영은 `LLM_CHAT_MODEL=chat`을 넣어야 챗봇이 보고서용 별칭(`report`)으로 가지 않습니다(08 F-CHAT-03 2번).

export function createChatLlmFromEnv(
  env: NodeJS.ProcessEnv,
  options: { timeoutSec: number; aliases?: { db: Parameters<typeof createLlmModelPicker>[0]["db"]; sendOpsAlert: SendOpsAlert; logger: Logger } },
): LlmClient | null {
  const chatModel = env.LLM_CHAT_MODEL?.trim();
  const llm = createLlmFromEnv(chatModel ? { ...env, LLM_MODEL: chatModel } : env, { timeoutSec: options.timeoutSec, mockResponders: { CHAT: mockChatResponder } });
  const models = readLlmModelEnv(env);
  if (!llm || !options.aliases || !models) return llm;
  void alertRejectedAllowedModels(models, options.aliases);
  return withLlmModelAliases(llm, createLlmModelPicker({ ...options.aliases, models }));
}

/**
 * 챗봇의 규칙 기반 가드레일(보안 SR-03·SR-07). 막으면 챗봇은 "답할 수 없음"으로 답하고 막은 수를 셉니다(8장 F-CHAT-03 7번).
 * 챗봇 지시문은 문장이 짧아, 한 문장이 통째로 나와도 유출로 봅니다(SR-39, #1089).
 * 이벤트에는 이유 코드와 개수만 있고 질문·답 원문은 없습니다.
 */
export function createChatGuardrail(options: { promptLeakMinChars: number; logger: Logger }): LlmGuardrail {
  return createRuleGuardrail({
    promptLeakMinChars: options.promptLeakMinChars,
    isPromptSentenceLeakBlocked: true,
    onEvent: (event) => options.logger.warn("LLM 가드레일 보안 이벤트", { ...event }),
  });
}

/** `LLM_PROVIDER=mock`일 때의 답: 첫 조각의 첫 줄을 그대로 옮깁니다(개발·시연용). */
export function mockChatResponder(request: LlmRequest): string {
  const first = /<조각 id="([^"]+)">\n([^\n]*)/.exec(request.user);
  if (!first) return JSON.stringify({ sentences: [{ text: "보고서에서 찾을 수 없습니다", chunkIds: [] }] });
  return JSON.stringify({ sentences: [{ text: first[2], chunkIds: [first[1]] }] });
}
