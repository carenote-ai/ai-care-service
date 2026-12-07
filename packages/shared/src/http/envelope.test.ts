import { describe, expect, it } from "vitest";
import { errorBody, ok, okList } from "./envelope.js";

describe("응답 봉투", () => {
  it("성공", () => {
    expect(ok("t", { a: 1 })).toEqual({ data: { a: 1 }, meta: { traceId: "t" } });
  });
  it("목록", () => {
    expect(okList("t", [1], "c")).toEqual({ data: [1], meta: { nextCursor: "c", traceId: "t" } });
  });
  it("실패는 details를 비워도 null로 남긴다", () => {
    expect(errorBody("t", "X", "m")).toEqual({ error: { code: "X", message: "m", details: null, traceId: "t" } });
  });
});
