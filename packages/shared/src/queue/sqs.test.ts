import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/load.js";
import { LONG_POLL_WAIT_SEC } from "./constants.js";
import { startFakeSqs, type FakeSqs } from "./fake-sqs.js";
import { createOutbox } from "./outbox.js";
import { createSqsClient, createSqsGateway, readSqsEnv, type SqsGateway } from "./sqs.js";
import { createLogger } from "../logger.js";

const config = loadConfig();
const urls = { EMERGENCY: "http://fake/000000000000/ai-care-emergency", REPORT: "http://fake/000000000000/ai-care-report" };

describe("SQS 발행 (가짜 SQS 서버, 실제 AWS SDK 클라이언트)", () => {
  let fake: FakeSqs;
  let gateway: SqsGateway;
  let client: ReturnType<typeof createSqsClient>;

  beforeAll(async () => {
    fake = await startFakeSqs();
    // SDK 기본 자격 증명 대신 더미 값. 실제 키가 아닙니다.
    process.env.AWS_ACCESS_KEY_ID = "local";
    process.env.AWS_SECRET_ACCESS_KEY = "local";
    client = createSqsClient({ endpoint: fake.endpoint, region: "ap-northeast-2" });
    gateway = createSqsGateway({ client, urls, publishTimeoutSec: config.outbox.publish_timeout_sec });
  });
  afterAll(async () => {
    client.destroy();
    await fake.close();
  });

  it("정상이면 본문을 그대로 보낸다", async () => {
    fake.mode = "ok";
    await gateway.send("EMERGENCY", '{"a":1}');
    expect(fake.sentBodies()).toContain('{"a":1}');
  });

  it("지연 시간을 `DelaySeconds`로 보낸다", async () => {
    fake.mode = "ok";
    await gateway.send("EMERGENCY", "delayed", { delaySec: 2 });
    const call = fake.calls.filter((c) => c.action === "SendMessage").at(-1);
    expect(call?.input.DelaySeconds).toBe(2);
  });

  it("응답이 없으면 `outbox.publish_timeout_sec`가 지난 뒤 실패한다", async () => {
    fake.mode = "hang";
    const started = Date.now();
    await expect(gateway.send("EMERGENCY", "hang")).rejects.toThrow();
    const elapsedMs = Date.now() - started;
    const limitMs = config.outbox.publish_timeout_sec * 1000;
    expect(elapsedMs).toBeGreaterThanOrEqual(limitMs - 100);
    expect(elapsedMs).toBeLessThan(limitMs + 1500);
  });

  it("오류 응답에도 SDK가 다시 보내지 않는다 (자체 재시도 0)", async () => {
    fake.mode = "error";
    const before = fake.sendCount();
    await expect(gateway.send("EMERGENCY", "fail")).rejects.toThrow();
    expect(fake.sendCount() - before).toBe(1);
  });

  it("받을 때 롱 폴링 대기를 쓰고, HTTP 읽기 제한시간은 그보다 길다", async () => {
    fake.mode = "ok";
    await gateway.receive("EMERGENCY", 1);
    const call = fake.calls.filter((c) => c.action === "ReceiveMessage").at(-1);
    expect(call?.input.WaitTimeSeconds).toBe(LONG_POLL_WAIT_SEC);

    const handler = client.config.requestHandler as unknown as { httpHandlerConfigs(): { requestTimeout?: number } };
    expect(handler.httpHandlerConfigs().requestTimeout).toBeGreaterThan(LONG_POLL_WAIT_SEC * 1000);
  });
});

describe("재발송 기준과 발행 제한시간 (설정 파일)", () => {
  it("발행 제한시간이 재발송 기준보다 짧다", () => {
    expect(config.outbox.publish_timeout_sec).toBeLessThan(config.outbox.republish_after_sec);
  });

  it("발행 제한시간이 재발송 기준 이상이면 아웃박스를 만들 수 없다", () => {
    const logger = createLogger({ service: "test", write: () => undefined });
    const bad = { ...config.outbox, publish_timeout_sec: config.outbox.republish_after_sec };
    expect(() => createOutbox({ db: {} as never, sqs: { send: async () => undefined }, config: bad, logger })).toThrow(
      "outbox.publish_timeout_sec",
    );
  });
});

describe("환경변수", () => {
  it("큐 주소가 없으면 키 이름만 알리고 실패한다", () => {
    expect(() => readSqsEnv({})).toThrow("SQS_EMERGENCY_QUEUE_URL");
  });

  it("로컬 값을 읽는다", () => {
    const env = readSqsEnv({
      SQS_EMERGENCY_QUEUE_URL: urls.EMERGENCY,
      SQS_REPORT_QUEUE_URL: urls.REPORT,
      SQS_ENDPOINT: "http://localhost:9324",
    });
    expect(env.urls.REPORT).toBe(urls.REPORT);
    expect(env.endpoint).toBe("http://localhost:9324");
  });
});
