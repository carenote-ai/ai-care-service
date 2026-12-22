import { describe, expect, it } from "vitest";
import { createDatabase } from "./client.js";

// 연결하지 않고 풀 설정만 봅니다.
const URL = "postgres://nobody:nothing@127.0.0.1:9/none";

describe("요청 처리 DB 연결 풀", () => {
  it("넘긴 max가 풀의 최대 연결 수가 된다", async () => {
    const database = createDatabase(URL, { max: 5 });
    expect(database.db.$client.options.max).toBe(5);
    await database.close();
  });

  it("max를 정하지 않으면 10이다", async () => {
    const database = createDatabase(URL);
    expect(database.db.$client.options.max).toBe(10);
    await database.close();
  });
});
