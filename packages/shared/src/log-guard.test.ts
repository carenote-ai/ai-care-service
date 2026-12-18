import { describe, expect, it } from "vitest";
import { findForbiddenLogContent } from "./log-guard.js";
import { createLogger } from "./logger.js";

describe("로그 금지 항목 검사 (규약 10, #168)", () => {
  it("공통 로거가 가린 줄은 통과한다", () => {
    const lines: string[] = [];
    const logger = createLogger({ service: "test", write: (line) => lines.push(line) });
    logger.info("요청 처리", { traceId: "t-1", userName: "홍길동", accessToken: "secret-token", nested: { guardianPhone: "010-1234-5678" } });
    expect(findForbiddenLogContent(lines.join("\n"), ["홍길동", "secret-token"])).toEqual([]);
  });

  it("가려지지 않은 민감 키, 전화번호·주민등록번호 모양, 시험이 넣은 값을 찾고 사유에 값은 적지 않는다", () => {
    const text = [
      JSON.stringify({ msg: "a", password: "pw-1" }),
      "plain line 010-9876-5432",
      JSON.stringify({ msg: "b", note: "900101-1234567" }),
      JSON.stringify({ msg: "c", detail: "김가상 어르신" }),
    ].join("\n");
    const problems = findForbiddenLogContent(text, ["김가상"]);
    expect(problems).toEqual(["1번째 줄: 민감한 키 password의 값이 가려지지 않음", "2번째 줄: 전화번호 모양", "3번째 줄: 주민등록번호 모양", "4번째 줄: 금지 값 1번"]);
    expect(problems.join("")).not.toContain("김가상");
  });
});
