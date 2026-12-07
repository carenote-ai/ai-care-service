import { describe, expect, it } from "vitest";
import { createLogger } from "./logger.js";

function collect() {
  const lines: string[] = [];
  return { lines, write: (line: string) => void lines.push(line) };
}

describe("createLogger", () => {
  it("JSON 한 줄에 ts, level, service, traceId, msg를 담는다", () => {
    const { lines, write } = collect();
    createLogger({ service: "api", write }).info("시작", { traceId: "trace-1", incidentId: "i-1" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("\n");
    const record = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(record).toMatchObject({ level: "info", service: "api", traceId: "trace-1", msg: "시작", incidentId: "i-1" });
    expect(typeof record.ts).toBe("string");
  });

  it("traceId가 없으면 null로 남긴다", () => {
    const { lines, write } = collect();
    createLogger({ service: "api", write }).info("시작");
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ traceId: null });
  });

  it("이름·전화번호·토큰·비밀번호·프롬프트 값은 찍히지 않는다", () => {
    const { lines, write } = collect();
    createLogger({ service: "api", write }).info("요청", {
      name: "김순이",
      phone: "010-1234-5678",
      accessToken: "secret-access",
      password: "pw-1234",
      prompt: "원문 프롬프트",
      nested: { guardianPhone: "010-9999-9999", address: "서울시 어딘가 1-1", rrn: "000000-0000000" },
    });
    const line = lines[0] ?? "";
    for (const secret of ["김순이", "010-1234-5678", "secret-access", "pw-1234", "원문 프롬프트", "010-9999-9999", "서울시 어딘가", "000000-0000000"]) {
      expect(line).not.toContain(secret);
    }
    expect(line).toContain("[REDACTED]");
  });

  it("레벨 아래는 남기지 않는다", () => {
    const { lines, write } = collect();
    const logger = createLogger({ service: "api", level: "warn", write });
    logger.debug("무시");
    logger.info("무시");
    logger.warn("남김");
    logger.error("남김");
    expect(lines).toHaveLength(2);
  });

  it("child는 묶음 필드를 이어 쓴다", () => {
    const { lines, write } = collect();
    createLogger({ service: "worker", write }).child({ traceId: "t-9", messageType: "FALL" }).info("처리");
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ traceId: "t-9", messageType: "FALL" });
  });
});
