import { describe, expect, it } from "vitest";
import {
  AGGREGATE_TEXT,
  answerFrom,
  buildChatUserPrompt,
  CHAT_SYSTEM_PROMPT,
  checkSentences,
  isAggregateQuestion,
  NOT_FOUND_TEXT,
  parseLlmOutput,
  restoreVisibleNames,
  sectionNameOf,
  sourcesOf,
  unavailableAnswer,
  aggregateAnswer,
} from "./answer.js";
import type { ReportSearchChunk } from "./search.service.js";

// 이슈 #167: 출력 검사·출처·이름 되돌리기·집계 질문 판별 (명세 08 F-CHAT-03 3·5·6번, 06장 8-8)

const REPORT_A = "00000000-0000-4000-8000-00000000000a";
const REPORT_B = "00000000-0000-4000-8000-00000000000b";
const SUBJECT = "[대상자:1a2b3c4d]";
const OTHER = "[대상자:9f8e7d6c]";

const chunk = (id: string, content: string, overrides: Partial<ReportSearchChunk> = {}): ReportSearchChunk => ({
  chunkId: id,
  reportId: REPORT_A,
  reportType: "DAILY",
  reportDate: "2026-12-07",
  audience: "INTERNAL",
  section: 4,
  contentPseudo: content,
  ...overrides,
});

const chunks = [
  chunk("c-1", `안부확인\n${SUBJECT} 점심 식사 횟수: 2, 시작 14:30`),
  chunk("c-2", "종합 상태: 식사 확인, 복약 복용", { section: 2 }),
  chunk("c-3", "권고 사항: 물 자주 드시기", { reportId: REPORT_B, reportDate: "2026-12-06", section: 7 }),
];

describe("집계 질문 판별", () => {
  it.each(["이번 달 오탐 몇 건이야?", "가장 많이 넘어진 분은?", "지난주 낙상 횟수 알려줘", "식사 거른 날 몇 번이야", "평균 활동량은?"])("%s → 집계", (question) => {
    expect(isAggregateQuestion(question)).toBe(true);
  });

  it.each(["어제 점심은 드셨어?", "복약은 어떻게 하셨나요", "최근 권고 사항이 뭐야", "10분 넘게 누워 계셨어?"])("%s → 집계 아님", (question) => {
    expect(isAggregateQuestion(question)).toBe(false);
  });

  it("집계 안내는 고정 문장 한 줄이고 링크는 넘긴 값 그대로다", () => {
    expect(aggregateAnswer(false)).toEqual({ answerType: "AGGREGATE_REDIRECT", sentences: [{ text: AGGREGATE_TEXT, sourceNos: [] }], sources: [], statisticsLink: false });
    expect(aggregateAnswer(true).statisticsLink).toBe(true);
  });
});

describe("LLM 요청", () => {
  it("조각은 id를 단 데이터 칸에 넣고, 가린 질문만 싣는다", () => {
    const prompt = buildChatUserPrompt(`${SUBJECT} 점심은?`, chunks.slice(0, 1));
    expect(prompt).toContain('<조각 id="c-1" ');
    expect(prompt).toContain(`질문: ${SUBJECT} 점심은?`);
  });

  it("조각마다 보고서 날짜·종류·항목 이름을 속성으로 넣고, 보고서 ID·대상자 표기는 속성에 넣지 않는다 (#1104)", () => {
    const prompt = buildChatUserPrompt("2026-12-18 한줄 요약해줘", [
      chunk("c-1", "오늘의 한 줄 요약: 평소처럼 지내셨습니다", { reportDate: "2026-12-18", section: 1 }),
      chunk("c-2", "6하원칙 요약: 거실에서 넘어짐", { reportType: "INCIDENT", reportId: REPORT_B, reportDate: "2026-12-17", section: 0 }),
    ]);
    expect(prompt).toContain('<조각 id="c-1" 날짜="2026-12-18" 종류="일일 리포트" 항목="오늘의 한 줄 요약">\n오늘의 한 줄 요약: 평소처럼 지내셨습니다\n</조각>');
    expect(prompt).toContain('<조각 id="c-2" 날짜="2026-12-17" 종류="사건 보고서" 항목="6하원칙 요약">');
    const tags = prompt.match(/<조각 [^>]*>/g) ?? [];
    expect(tags).toHaveLength(2);
    for (const tag of tags) {
      expect(tag).not.toContain(REPORT_A);
      expect(tag).not.toContain(REPORT_B);
      expect(tag).not.toContain("[대상자:");
    }
  });

  it("지시문은 날짜가 든 질문에 그 날짜의 조각만 쓰게 하고, 조각 속성도 데이터로 다룬다 (#1104)", () => {
    expect(CHAT_SYSTEM_PROMPT).toContain("질문에 날짜가 있으면 그 날짜의 조각만 근거로 쓴다");
    expect(CHAT_SYSTEM_PROMPT).toMatch(/속성/);
  });
});

describe("출력 형식", () => {
  it("형식이 맞으면 읽고, 틀리면 null", () => {
    expect(parseLlmOutput('{"sentences":[{"text":"a","chunkIds":["c-1"]}]}')).toEqual({ sentences: [{ text: "a", chunkIds: ["c-1"] }] });
    expect(parseLlmOutput("문장입니다")).toBeNull();
    expect(parseLlmOutput('{"answer":"a"}')).toBeNull();
    expect(parseLlmOutput('{"sentences":[{"text":"a"}]}')).toBeNull();
  });

  const JSON_ANSWER = '{"sentences":[{"text":"a","chunkIds":["c-1"]}]}';

  it.each([
    ["```json 코드 블록", `\`\`\`json\n${JSON_ANSWER}\n\`\`\``],
    ["``` 코드 블록", `\`\`\`\n${JSON_ANSWER}\n\`\`\``],
    ["앞뒤 설명 글", `답은 다음과 같습니다.\n${JSON_ANSWER}\n도움이 되었기를 바랍니다.`],
    ["코드 블록과 앞뒤 설명 글", `답입니다.\n\`\`\`json\n${JSON_ANSWER}\n\`\`\`\n이상입니다.`],
  ])("%s이 붙은 답도 읽는다 (#1078)", (_name, content) => {
    expect(parseLlmOutput(content)).toEqual({ sentences: [{ text: "a", chunkIds: ["c-1"] }] });
  });

  it.each([
    ["칸 이름이 다른 JSON", '```json\n{"answer":"a"}\n```'],
    ["chunkIds가 없는 JSON", '```json\n{"sentences":[{"text":"a"}]}\n```'],
    ["중간에 끊긴 JSON", '```json\n{"sentences":[{"text":"a","chunkIds":["c-1"]}'],
    ["JSON이 없는 코드 블록", "```\n문장입니다\n```"],
    ["빈 답", ""],
  ])("코드 블록으로 감쌌어도 형식이 틀리면 null: %s (#1078)", (_name, content) => {
    expect(parseLlmOutput(content)).toBeNull();
  });
});

describe("출력 검사", () => {
  it("근거 조각이 있고 숫자가 조각에 그대로 있는 문장은 남긴다", () => {
    const { kept, removedCount } = checkSentences({ sentences: [{ text: `${SUBJECT}님은 점심을 2번 드셨고 14시 30분에 시작했습니다.`, chunkIds: ["c-1"] }] }, chunks);
    expect(removedCount).toBe(0);
    expect(kept).toHaveLength(1);
  });

  it("조각에 없는 숫자가 든 문장은 지운다", () => {
    const { kept, removedCount } = checkSentences(
      {
        sentences: [
          { text: "점심을 3번 드셨습니다.", chunkIds: ["c-1"] },
          { text: "점심 식사를 확인했습니다.", chunkIds: ["c-2"] },
        ],
      },
      chunks,
    );
    expect(removedCount).toBe(1);
    expect(kept.map((sentence) => sentence.text)).toEqual(["점심 식사를 확인했습니다."]);
  });

  it("숫자 일부만 같은 것(\"1\"과 \"14\")은 같은 숫자가 아니다", () => {
    expect(checkSentences({ sentences: [{ text: "1번 드셨습니다.", chunkIds: ["c-1"] }] }, chunks).removedCount).toBe(1);
  });

  it("앞의 0만 다른 숫자는 같은 숫자로 본다(12월 07일과 7일)", () => {
    expect(checkSentences({ sentences: [{ text: "7일 기록입니다.", chunkIds: ["c-4"] }] }, [chunk("c-4", "일자: 2026-12-07")]).removedCount).toBe(0);
  });

  describe("인용한 조각의 보고서 날짜도 근거 숫자로 센다 (#1104)", () => {
    const summary = (id: string, reportDate: string) =>
      chunk(id, "오늘의 한 줄 요약: 평소처럼 식사하고 산책하셨습니다", { reportDate, section: 1 });

    it("2026-12-18 조각을 인용한 \"12월 18일 …\" 문장은 남긴다", () => {
      const { kept, removedCount } = checkSentences(
        { sentences: [{ text: "12월 18일 한 줄 요약은 평소처럼 식사하고 산책하셨다는 내용입니다.", chunkIds: ["s-18"] }] },
        [summary("s-18", "2026-12-18"), summary("s-17", "2026-12-17")],
      );
      expect(removedCount).toBe(0);
      expect(kept).toHaveLength(1);
    });

    it("연도까지 쓴 \"2026년 12월 18일\"도 남긴다", () => {
      expect(
        checkSentences({ sentences: [{ text: "2026년 12월 18일에는 평소처럼 지내셨습니다.", chunkIds: ["s-18"] }] }, [summary("s-18", "2026-12-18")]).removedCount,
      ).toBe(0);
    });

    it("같은 문장이 2026-12-17 조각을 인용하면 지운다(검색된 다른 조각의 날짜는 근거가 아니다)", () => {
      const { kept, removedCount } = checkSentences(
        { sentences: [{ text: "12월 18일 한 줄 요약은 평소처럼 식사하고 산책하셨다는 내용입니다.", chunkIds: ["s-17"] }] },
        [summary("s-18", "2026-12-18"), summary("s-17", "2026-12-17")],
      );
      expect(removedCount).toBe(1);
      expect(kept).toEqual([]);
    });

    it("조각 글에 없는 수치는 날짜와 함께 써도 지운다(서 있던 시간 95분, 조각에는 90)", () => {
      const standing = chunk("a-18", "활동 요약: 서 있던 시간 90분", { reportDate: "2026-12-18", section: 3 });
      expect(checkSentences({ sentences: [{ text: "12월 18일 서 있던 시간은 95분입니다.", chunkIds: ["a-18"] }] }, [standing]).removedCount).toBe(1);
      expect(checkSentences({ sentences: [{ text: "12월 18일 서 있던 시간은 90분입니다.", chunkIds: ["a-18"] }] }, [standing]).removedCount).toBe(0);
    });
  });

  it("가명 표기 속 16진수는 숫자로 세지 않는다", () => {
    expect(checkSentences({ sentences: [{ text: `${OTHER}님 기록입니다.`, chunkIds: ["c-2"] }] }, chunks).removedCount).toBe(0);
  });

  it("출처 조각 ID가 없거나 검색되지 않은 조각을 가리키는 문장은 지운다", () => {
    const { kept, removedCount } = checkSentences(
      {
        sentences: [
          { text: "근거가 없습니다.", chunkIds: [] },
          { text: "다른 대상자 이야기입니다.", chunkIds: ["c-999"] },
          { text: "섞여 있습니다.", chunkIds: ["c-2", "c-999"] },
        ],
      },
      chunks,
    );
    expect(kept).toEqual([]);
    expect(removedCount).toBe(3);
  });

  it("\"보고서에서 찾을 수 없습니다\"는 지운 문장으로 세지 않고 답에서 뺀다", () => {
    expect(checkSentences({ sentences: [{ text: `${NOT_FOUND_TEXT}.`, chunkIds: [] }] }, chunks)).toEqual({ kept: [], removedCount: 0 });
  });
});

describe("출처와 답", () => {
  it("보고서 항목 단위로 묶고 1부터 번호를 매긴다", () => {
    const { sources, noOf } = sourcesOf([...chunks, chunk("c-5", "안부확인 둘째 조각")]);
    expect(sources).toEqual([
      { no: 1, reportId: REPORT_A, reportType: "DAILY", reportDate: "2026-12-07", section: 4, sectionName: "안부확인 기록" },
      { no: 2, reportId: REPORT_A, reportType: "DAILY", reportDate: "2026-12-07", section: 2, sectionName: "종합 상태" },
      { no: 3, reportId: REPORT_B, reportType: "DAILY", reportDate: "2026-12-06", section: 7, sectionName: "권고 사항" },
    ]);
    expect(noOf("c-5")).toBe(1);
  });

  it("구성 항목 이름은 보고서 종류와 전달본에 따라 다르다", () => {
    expect(sectionNameOf({ reportType: "INCIDENT", audience: "INTERNAL", section: 5 })).toBe("감지 근거");
    expect(sectionNameOf({ reportType: "DAILY", audience: "GUARDIAN", section: 8 })).toBe("수행기관");
    expect(sectionNameOf({ reportType: "DAILY", audience: "INTERNAL", section: 8 })).toBe("검토 기록");
  });

  it("답은 문장이 가리킨 항목만 출처로 싣고, 남은 문장이 없으면 NOT_FOUND다", () => {
    const visible = new Map([[SUBJECT, "김가상"]]);
    const answer = answerFrom([{ text: `${SUBJECT}님 권고 사항입니다.`, chunkIds: ["c-3"] }], chunks, visible);
    expect(answer).toEqual({
      answerType: "ANSWERED",
      sentences: [{ text: "김가상님 권고 사항입니다.", sourceNos: [1] }],
      sources: [{ no: 1, reportId: REPORT_B, reportType: "DAILY", reportDate: "2026-12-06", section: 7, sectionName: "권고 사항" }],
      statisticsLink: false,
    });
    expect(answerFrom([], chunks, visible)).toEqual({ answerType: "NOT_FOUND", sentences: [{ text: NOT_FOUND_TEXT, sourceNos: [] }], sources: [], statisticsLink: false });
  });

  it("LLM을 쓸 수 없으면 고정 안내 한 줄과 검색된 출처 목록만 준다", () => {
    const answer = unavailableAnswer(chunks);
    expect(answer.answerType).toBe("LLM_UNAVAILABLE");
    expect(answer.sentences).toEqual([{ text: "지금 답할 수 없습니다", sourceNos: [] }]);
    expect(answer.sources.map((source) => source.no)).toEqual([1, 2, 3]);
  });
});

describe("이름 되돌리기", () => {
  it("볼 수 있는 사람만 실명, 나머지 가명은 \"다른 분\", 자리표는 생략 표시", () => {
    const text = `${SUBJECT}님과 ${OTHER}님, 연락처 [전화번호1]`;
    expect(restoreVisibleNames(text, new Map([[SUBJECT, "김가상"]]))).toBe("김가상님과 다른 분님, 연락처 (전화번호 생략)");
  });
});
