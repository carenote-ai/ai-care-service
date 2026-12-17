import { describe, expect, it } from "vitest";
import { messagesWithTrace } from "./trace-logs.js";

describe("로그의 traceId 찾기", () => {
  it("traceId가 같은 JSON 줄의 msg만 모으고 JSON이 아닌 줄은 건너뛴다", () => {
    const text = [
      "> tsx src/main.ts",
      JSON.stringify({ ts: "t", level: "info", service: "api", traceId: "abc-123", msg: "요청 처리" }),
      JSON.stringify({ ts: "t", level: "info", service: "api", traceId: "other", msg: "다른 요청" }),
      '{"traceId":"abc-123","msg":"잘린',
      JSON.stringify({ ts: "t", level: "info", service: "worker", traceId: "abc-123", msg: "메시지 처리 완료" }),
    ].join("\r\n");
    expect(messagesWithTrace(text, "abc-123")).toEqual(["요청 처리", "메시지 처리 완료"]);
    expect(messagesWithTrace(text, "none")).toEqual([]);
  });
});
