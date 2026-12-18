import { describe, expect, it } from "vitest";
import { metricsRegistry } from "../metrics/catalog.js";
import { LlmError, type LlmClient } from "./llm.js";
import { withLlmMetrics } from "./llm-metrics.js";

describe("LLM 호출 지표 (F-OPS-02, #168)", () => {
  it("성공은 시간만, 실패는 시간과 실패 종류별 수를 세고 요청 본문은 지표에 없다", async () => {
    metricsRegistry.resetValues();
    let fail = false;
    const inner: LlmClient = {
      modelName: "mock",
      complete: async () => {
        if (fail) throw new LlmError("TIMEOUT");
        return { content: "{}", model: "mock" };
      },
    };
    let clock = 0;
    const llm = withLlmMetrics(inner, () => (clock += 1500));
    await llm.complete({ task: "DAILY_REPORT", system: "시스템 지시 원문", user: "김가상 어르신 기록" });
    fail = true;
    await expect(llm.complete({ task: "CHAT", system: "s", user: "u" })).rejects.toBeInstanceOf(LlmError);
    const text = await metricsRegistry.render();
    expect(text).toContain('llm_request_duration_seconds_count{task="DAILY_REPORT",result="success"} 1');
    expect(text).toContain('llm_request_duration_seconds_sum{task="DAILY_REPORT",result="success"} 1.5');
    expect(text).toContain('llm_request_failures_total{task="CHAT",kind="TIMEOUT"} 1');
    expect(text).not.toContain("김가상");
    expect(text).not.toContain("시스템 지시 원문");
    expect(llm.modelName).toBe("mock");
  });
});
