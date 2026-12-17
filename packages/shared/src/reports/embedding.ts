import { createHash } from "node:crypto";
import { z } from "zod";

// 임베딩 호출 (명세 06장 7, 08 F-CHAT-01 4·9번). 색인(#165)과 챗봇 검색(#166)이 같은 함수를 씁니다.
// LiteLLM(OpenAI 형식 `/embeddings`)과 가짜 구현 둘뿐입니다. 보내는 글은 가명 처리한 것만이고 로그에 남기지 않습니다.

/** `report_chunks.embedding`의 차원 (07장 4-9) */
export const EMBEDDING_DIM = 1024;

export interface Embedder {
  readonly model: string;
  /** 글마다 벡터 하나. 실패하면 `EmbeddingError`를 던집니다. */
  embed(texts: readonly string[]): Promise<number[][]>;
}

export class EmbeddingError extends Error {
  constructor(readonly kind: "TIMEOUT" | "HTTP" | "NETWORK" | "BAD_RESPONSE") {
    super(kind);
    this.name = "EmbeddingError";
  }
}

/** 본문에서 정해진 벡터를 만듭니다. */
export function createMockEmbedder(model = "mock"): Embedder {
  return {
    model,
    async embed(texts) {
      return texts.map((text) => {
        const vector: number[] = [];
        for (let block = 0; vector.length < EMBEDDING_DIM; block += 1) {
          for (const byte of createHash("sha256").update(`${block}:${text}`).digest()) vector.push(byte / 255 - 0.5);
        }
        return vector.slice(0, EMBEDDING_DIM);
      });
    },
  };
}

const responseSchema = z.object({ data: z.array(z.object({ index: z.number().int(), embedding: z.array(z.number()).length(EMBEDDING_DIM) })) });

export function createOpenAiEmbedder(options: { baseUrl: string; model: string; apiKey?: string; timeoutSec: number; fetchImpl?: typeof fetch }): Embedder {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `${options.baseUrl.replace(/\/+$/, "")}/embeddings`;
  return {
    model: options.model,
    async embed(texts) {
      if (texts.length === 0) return [];
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}) },
          body: JSON.stringify({ model: options.model, input: texts }),
          signal: AbortSignal.timeout(options.timeoutSec * 1000),
        });
      } catch (error) {
        const name = error instanceof Error ? error.name : "";
        throw new EmbeddingError(name === "TimeoutError" || name === "AbortError" ? "TIMEOUT" : "NETWORK");
      }
      if (!response.ok) throw new EmbeddingError("HTTP");
      const parsed = responseSchema.safeParse(await response.json().catch(() => null));
      if (!parsed.success || parsed.data.data.length !== texts.length) throw new EmbeddingError("BAD_RESPONSE");
      return [...parsed.data.data].sort((a, b) => a.index - b.index).map((entry) => entry.embedding);
    },
  };
}

/**
 * `EMBEDDING_PROVIDER`가 `mock`이면 가짜 구현, 비어 있으면 `null`(색인 꺼짐), 그 밖은 LiteLLM입니다.
 * LiteLLM은 `LLM_BASE_URL`(과 `LLM_API_KEY`)을 같이 쓰고 모델은 `EMBEDDING_MODEL`입니다. 값이 모자라면 `null`입니다.
 * `model`을 주면 `EMBEDDING_MODEL` 대신 씁니다(재색인).
 */
export function createEmbedderFromEnv(env: NodeJS.ProcessEnv, options: { timeoutSec: number; model?: string }): Embedder | null {
  const provider = env.EMBEDDING_PROVIDER?.trim() ?? "";
  const model = options.model ?? env.EMBEDDING_MODEL?.trim() ?? "";
  if (provider === "") return null;
  if (provider === "mock") return createMockEmbedder(model || "mock");
  const baseUrl = env.LLM_BASE_URL?.trim() ?? "";
  if (baseUrl === "" || model === "") return null;
  const apiKey = env.LLM_API_KEY?.trim();
  return createOpenAiEmbedder({ baseUrl, model, timeoutSec: options.timeoutSec, ...(apiKey ? { apiKey } : {}) });
}
