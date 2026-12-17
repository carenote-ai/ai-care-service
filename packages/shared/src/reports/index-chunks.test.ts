import { describe, expect, it } from "vitest";
import { chunkLines, guardianDailySections } from "./index-chunks.js";
import { createMockEmbedder, createOpenAiEmbedder, EMBEDDING_DIM, EmbeddingError, createEmbedderFromEnv } from "./embedding.js";

// 이슈 #165: 행 단위 조각 나누기(800/100 규칙)와 임베딩 호출.

describe("chunkLines (F-CHAT-01 3번)", () => {
  const row = (n: number, size = 30) => `${n}`.padEnd(size, "가");

  it("최대 길이 안이면 한 조각이다", () => {
    expect(chunkLines([row(1), row(2)], 100, 40)).toEqual([`${row(1)}\n${row(2)}`]);
  });

  it("행 경계에서 나누고, 다음 조각은 앞 조각의 끝 행으로 겹친다", () => {
    const chunks = chunkLines([row(1), row(2), row(3), row(4)], 70, 40);
    expect(chunks).toEqual([`${row(1)}\n${row(2)}`, `${row(2)}\n${row(3)}`, `${row(3)}\n${row(4)}`]);
  });

  it("끝 행이 겹침 길이보다 길면 겹치지 않고 행을 자르지 않는다", () => {
    expect(chunkLines([row(1, 60), row(2, 60)], 100, 40)).toEqual([row(1, 60), row(2, 60)]);
  });

  it("한 행이 최대 길이를 넘으면 겹치게 잘라 모든 글자가 남는다", () => {
    const long = Array.from({ length: 250 }, (_, i) => String.fromCharCode(0xac00 + i)).join("");
    const chunks = chunkLines(["머리", long], 100, 20);
    expect(chunks[0]).toBe("머리");
    expect(chunks.slice(1).every((chunk) => chunk.length <= 100)).toBe(true);
    expect(chunks[1]!.slice(-20)).toBe(chunks[2]!.slice(0, 20));
    expect(chunks.slice(1).map((chunk, i) => (i === 0 ? chunk : chunk.slice(20))).join("")).toBe(long);
  });
});

describe("보호자용 전달본 구성", () => {
  it("원본 리포트의 구성 번호를 그대로 쓰고 빈 항목은 뺀다", () => {
    const sections = guardianDailySections({
      date: "2026-12-09",
      recipientName: "가상",
      summaryLine: "잘 지내셨습니다.",
      overallStatus: { activity: "NORMAL", health: "GOOD", meal: "CONFIRMED", medication: "TAKEN", emotion: "STABLE" },
      activity: { postureMinutes: { standing: 1, sitting: 2, lying: 3, absent: 4 }, hourly: [] },
      visitLogs: [],
      incidents: [],
      recommendations: [],
      agency: { name: "시범 기관", phone: null },
    });
    expect(sections.map((entry) => entry.section)).toEqual([0, 1, 2, 3, 8]);
    expect(sections[2]!.lines).toContain("건강: 양호");
  });
});

describe("임베딩 (F-CHAT-01 4·9번)", () => {
  it("가짜 구현은 같은 글에 같은 1024차원 벡터를 준다", async () => {
    const [a, b, c] = await createMockEmbedder().embed(["가", "가", "나"]);
    expect(a).toHaveLength(EMBEDDING_DIM);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });

  it("OpenAI 형식 `/embeddings`를 부르고 index 순서로 돌려준다", async () => {
    const vector = (value: number) => Array.from({ length: EMBEDDING_DIM }, () => value);
    let sent: { url: string; body: unknown } | null = null;
    const embedder = createOpenAiEmbedder({
      baseUrl: "http://litellm/v1/",
      model: "titan",
      timeoutSec: 5,
      fetchImpl: (async (url: string, init: RequestInit) => {
        sent = { url, body: JSON.parse(init.body as string) };
        return new Response(JSON.stringify({ data: [{ index: 1, embedding: vector(2) }, { index: 0, embedding: vector(1) }] }));
      }) as typeof fetch,
    });
    const result = await embedder.embed(["가", "나"]);
    expect(sent).toEqual({ url: "http://litellm/v1/embeddings", body: { model: "titan", input: ["가", "나"] } });
    expect(result.map((entry) => entry[0])).toEqual([1, 2]);
  });

  it("차원이 다르면 실패한다", async () => {
    const embedder = createOpenAiEmbedder({ baseUrl: "http://x", model: "m", timeoutSec: 5, fetchImpl: (async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [1] }] }))) as typeof fetch });
    await expect(embedder.embed(["가"])).rejects.toThrow(EmbeddingError);
  });

  it("설정이 없거나 모자라면 끈다", () => {
    expect(createEmbedderFromEnv({}, { timeoutSec: 1 })).toBeNull();
    expect(createEmbedderFromEnv({ EMBEDDING_PROVIDER: "litellm" }, { timeoutSec: 1 })).toBeNull();
    expect(createEmbedderFromEnv({ EMBEDDING_PROVIDER: "mock", EMBEDDING_MODEL: "a" }, { timeoutSec: 1, model: "b" })?.model).toBe("b");
  });
});
