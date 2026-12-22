import { describe, expect, it } from "vitest";
import { createLogger } from "../logger.js";
import { startOutboxRuntime } from "./runtime.js";

// 아웃박스 런타임의 연결 풀 크기. 접속되지 않는 주소로 켜서 설정만 보고 바로 닫습니다.
const logger = createLogger({ service: "test", write: () => undefined });
const start = (env: NodeJS.ProcessEnv) =>
  startOutboxRuntime({
    logger,
    queues: ["EMERGENCY"],
    env: { DB_URL: "postgres://nobody:nothing@127.0.0.1:9/none", SQS_EMERGENCY_QUEUE_URL: "http://127.0.0.1:9/000000000000/ai-care-emergency", AWS_REGION: "ap-northeast-2", ...env },
  });

describe("DB_OUTBOX_POOL_MAX", () => {
  it("값이 풀의 최대 연결 수가 된다", async () => {
    const runtime = start({ DB_OUTBOX_POOL_MAX: "3" });
    expect(runtime.pool.options.max).toBe(3);
    await runtime.close();
  });

  it.each([{}, { DB_OUTBOX_POOL_MAX: "" }])("없거나 빈 문자열이면 10이다(%j)", async (env) => {
    const runtime = start(env);
    expect(runtime.pool.options.max).toBe(10);
    await runtime.close();
  });

  it.each(["0", "-1", "2.5", "abc"])("1 이상의 정수가 아니면(%j) 키 이름을 알리고 켜지지 않는다", (value) => {
    expect(() => start({ DB_OUTBOX_POOL_MAX: value })).toThrow("환경변수를 확인해 주세요: DB_OUTBOX_POOL_MAX");
  });
});
