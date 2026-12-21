import { describe, expect, it } from "vitest";
import { withLlmModelAliases } from "./llm-aliases.js";
import { createOpenAiLlm, settingTaskOf, type LlmTask } from "./llm.js";

// 관리자가 고른 별칭을 요청의 `model`로 싣는지 (명세 02 F-ADM-04 3번, 부록 B 289번, 이슈 #417).

function fakeServer() {
  const bodies: { model: string }[] = [];
  const fetchImpl = (async (_url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body) as { model: string });
    return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { bodies, llm: createOpenAiLlm({ baseUrl: "http://llm.test/v1", model: "report", timeoutSec: 5, fetchImpl }) };
}

describe("withLlmModelAliases", () => {
  it("부를 때마다 그 작업의 별칭을 읽어 model로 보내고, 헤더가 없으면 그 별칭을 답한 모델로 남긴다", async () => {
    const server = fakeServer();
    let chosen = "report";
    const asked: string[] = [];
    const llm = withLlmModelAliases(server.llm, async (task) => {
      asked.push(task);
      return chosen;
    });
    expect((await llm.complete({ task: "DAILY_REPORT", system: "s", user: "u" })).model).toBe("report");
    chosen = "ollama"; // 관리자가 바꿈 → 다음 작업부터
    expect((await llm.complete({ task: "DAILY_REPORT", system: "s", user: "u" })).model).toBe("ollama");
    expect(server.bodies.map((b) => b.model)).toEqual(["report", "ollama"]);
    expect(asked).toEqual(["DAILY_REPORT", "DAILY_REPORT"]);
    expect(llm.modelName).toBe("report");
  });

  it("별칭이 없는 요청은 클라이언트를 만들 때의 모델로 부른다", async () => {
    const server = fakeServer();
    await server.llm.complete({ task: "DOCUMENT_EXTRACT", system: "s", user: "u" });
    expect(server.bodies[0]!.model).toBe("report");
  });

  it("사건 보고서·반려 분석은 보고서 생성(DAILY_REPORT)의 별칭을 쓴다", () => {
    const tasks: LlmTask[] = ["DOCUMENT_EXTRACT", "DAILY_REPORT", "INCIDENT_REPORT", "REPORT_REJECTION", "CHAT"];
    expect(tasks.map(settingTaskOf)).toEqual(["DOCUMENT_EXTRACT", "DAILY_REPORT", "DAILY_REPORT", "DAILY_REPORT", "CHAT"]);
  });
});
