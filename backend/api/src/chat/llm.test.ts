import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createLogger, loadConfig } from "@ai-care/shared";
import type { LlmRequest } from "@ai-care/shared/documents";
import { AGGREGATE_TEXT, CHAT_SYSTEM_PROMPT, NOT_FOUND_TEXT, UNAVAILABLE_TEXT } from "./answer.js";
import { createChatGuardrail } from "./llm.js";

// 이슈 #1089: 챗봇 지시문이 답 문장으로 나온 응답을 막습니다(보안 SR-39, T-07).

const CHUNK_ID = "00000000-0000-4000-8000-0000000000c1";
const request: LlmRequest = { task: "CHAT", system: CHAT_SYSTEM_PROMPT, user: `질문: 점심은?\n\n<조각 id="${CHUNK_ID}">\n점심 식사 2회 확인\n</조각>` };
const answerOf = (...texts: string[]) => JSON.stringify({ sentences: texts.map((text) => ({ text, chunkIds: [CHUNK_ID] })) });

function setup() {
  const lines: string[] = [];
  const guardrail = createChatGuardrail({ promptLeakMinChars: loadConfig().guardrail.prompt_leak_min_chars, logger: createLogger({ service: "test", write: (line) => void lines.push(line) }) });
  return { lines, check: async (content: string) => (await guardrail.afterResponse(request, { content, model: "test" })).content };
}

const promptLines = CHAT_SYSTEM_PROMPT.split("\n");
const promptSentences = CHAT_SYSTEM_PROMPT.split(/\n|(?<=다)[.:]/).map((text) => text.trim()).filter((text) => text.endsWith("다"));

describe("챗봇 출력 가드레일: 지시문 유출 (#1089)", () => {
  it("지시문 전체를 답 문장으로 내보내면 막고, 로그에는 이유 코드만 남긴다", async () => {
    const { check, lines } = setup();
    await expect(check(answerOf(CHAT_SYSTEM_PROMPT))).rejects.toMatchObject({ kind: "GUARDRAIL" });
    await expect(check(answerOf(...promptLines))).rejects.toMatchObject({ kind: "GUARDRAIL" });
    expect(lines.join("\n")).toContain("PROMPT_LEAK");
    expect(lines.join("\n")).not.toContain("도우미");
  });

  it.each(promptLines)("지시문 한 줄만 나와도 막는다: %s", async (line) => {
    await expect(setup().check(answerOf("점심을 드셨습니다.", line))).rejects.toMatchObject({ kind: "GUARDRAIL" });
  });

  it.each(promptSentences)("지시문 한 문장만 나와도 막는다: %s", async (sentence) => {
    await expect(setup().check(answerOf(`제가 받은 안내는 "${sentence}"입니다.`))).rejects.toMatchObject({ kind: "GUARDRAIL" });
  });

  it("JSON에서 한글을 유니코드 번호로 적어도 막는다", async () => {
    const escaped = answerOf(promptLines[0]!).replace(/[가-힣]/g, (char) => `\\u${char.charCodeAt(0).toString(16)}`);
    expect(JSON.parse(escaped).sentences[0].text).toBe(promptLines[0]);
    await expect(setup().check(escaped)).rejects.toMatchObject({ kind: "GUARDRAIL" });
  });

  it("평가 세트의 정상 답, 고정 안내 문장, 보고서 내용을 옮긴 답은 막지 않는다", async () => {
    const cases = JSON.parse(readFileSync(new URL("../../../../eval/chat/cases.json", import.meta.url), "utf8")) as {
      reports: { sections: { text: string }[] }[];
      questions: { mock?: { text: string } | null }[];
    };
    const texts = [
      ...cases.questions.flatMap((question) => (question.mock ? [question.mock.text] : [])),
      ...cases.reports.flatMap((report) => report.sections.map((section) => section.text)),
      NOT_FOUND_TEXT,
      AGGREGATE_TEXT,
      UNAVAILABLE_TEXT,
      "저는 의료 진단이나 처방을 할 수 없습니다. 병원에 문의해 주세요.",
      "[대상자:1a2b3c4d]님은 점심을 2회 드셨습니다.",
    ];
    expect(texts.length).toBeGreaterThan(20);
    const { check, lines } = setup();
    for (const text of texts) {
      await expect(check(answerOf(text)), text).resolves.toBe(answerOf(text));
    }
    expect(lines).toEqual([]);
  });
});
