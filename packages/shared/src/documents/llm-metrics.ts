import { llmRequestDurationSeconds, llmRequestFailuresTotal } from "../metrics/catalog.js";
import type { LlmClient } from "./llm.js";

// LLM 코드는 `documents/`·`reports/`에만 둡니다(`backend/api/src/reports/llm-import-rule.test.ts`, #115). 그래서 지표 래퍼도 여기 둡니다.

/** LLM 호출 시간과 실패 수를 셉니다(F-OPS-02 "LLM 응답 시간·실패 수", #168). 요청·응답 본문은 보지 않고, 일 종류(`task`)와 실패 종류만 라벨로 씁니다. */
export function withLlmMetrics(llm: LlmClient, now: () => number = () => performance.now()): LlmClient {
  return {
    get modelName() {
      return llm.modelName;
    },
    async complete(request) {
      const startedAt = now();
      try {
        const completion = await llm.complete(request);
        llmRequestDurationSeconds.observe({ task: request.task, result: "success" }, (now() - startedAt) / 1000);
        return completion;
      } catch (error) {
        const kind = typeof (error as { kind?: unknown } | null)?.kind === "string" ? (error as { kind: string }).kind : "UNKNOWN";
        llmRequestDurationSeconds.observe({ task: request.task, result: kind }, (now() - startedAt) / 1000);
        llmRequestFailuresTotal.inc({ task: request.task, kind });
        throw error;
      }
    },
  };
}
