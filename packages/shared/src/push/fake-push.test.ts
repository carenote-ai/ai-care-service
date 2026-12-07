import { describe, expect, it } from "vitest";
import { createLogger } from "../logger.js";
import { FakePushSender, fakePush } from "./fake-push.js";

function sender(mode = fakePush.alwaysSuccess()) {
  const lines: string[] = [];
  const logger = createLogger({ service: "worker", write: (line) => void lines.push(line) });
  return { lines, push: new FakePushSender(logger, mode) };
}
const message = { token: "device-token-secret", data: { type: "INCIDENT_ALERT" } };

describe("FakePushSender", () => {
  it("항상 성공", async () => {
    const { push } = sender(fakePush.alwaysSuccess());
    expect((await push.send(message)).ok).toBe(true);
    expect((await push.send(message)).ok).toBe(true);
  });

  it("항상 실패", async () => {
    const { push } = sender(fakePush.alwaysFail());
    expect((await push.send(message)).ok).toBe(false);
    expect((await push.send(message)).ok).toBe(false);
    expect(push.sent).toHaveLength(0);
  });

  it("n번째에 성공: 앞은 실패하고 n번째부터 성공", async () => {
    const { push } = sender(fakePush.succeedOnNth(3));
    const results = [await push.send(message), await push.send(message), await push.send(message), await push.send(message)];
    expect(results.map((r) => r.ok)).toEqual([false, false, true, true]);
    expect(push.attemptCount).toBe(4);
  });

  it("결과를 바꾸면 호출 횟수를 다시 센다", async () => {
    const { push } = sender(fakePush.alwaysFail());
    await push.send(message);
    push.setMode(fakePush.succeedOnNth(2));
    expect(push.attemptCount).toBe(0);
    expect((await push.send(message)).ok).toBe(false);
    expect((await push.send(message)).ok).toBe(true);
  });

  it("콘솔 로그를 남기되 토큰은 찍지 않는다", async () => {
    const { push, lines } = sender();
    await push.send(message);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("device-token-secret");
    expect(lines[0]).toContain("INCIDENT_ALERT");
  });
});
