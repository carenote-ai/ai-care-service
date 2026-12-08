import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/load.js";
import { LONG_POLL_WAIT_SEC } from "./constants.js";
import { startFakeSqs, type FakeSqs } from "./fake-sqs.js";
import { createOutbox } from "./outbox.js";
import { createSqsClient, createSqsGateway, QueueNotConfiguredError, readSqsEnv, type SqsGateway } from "./sqs.js";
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

  it("읽기로 한 큐의 주소만 필수이고, 그 큐의 주소만 돌려준다", () => {
    // 정기 워커(`WORKER_QUEUES=report`)는 긴급 큐 주소 없이 켜집니다.
    expect(readSqsEnv({ SQS_REPORT_QUEUE_URL: urls.REPORT }, ["REPORT"]).urls).toEqual({ REPORT: urls.REPORT });
    expect(() => readSqsEnv({ SQS_REPORT_QUEUE_URL: urls.REPORT }, ["EMERGENCY"])).toThrow("SQS_EMERGENCY_QUEUE_URL");
    // 다른 큐 주소가 있어도 읽기로 하지 않았으면 넣지 않습니다.
    expect(readSqsEnv({ SQS_EMERGENCY_QUEUE_URL: urls.EMERGENCY, SQS_REPORT_QUEUE_URL: urls.REPORT }, ["EMERGENCY"]).urls).toEqual({ EMERGENCY: urls.EMERGENCY });
    // 빈 값은 없는 것으로 봅니다.
    expect(() => readSqsEnv({ SQS_EMERGENCY_QUEUE_URL: "" }, ["EMERGENCY"])).toThrow("SQS_EMERGENCY_QUEUE_URL");
    // 큐를 정하지 않으면 두 큐 모두 필수입니다(지금 동작).
    expect(() => readSqsEnv({ SQS_EMERGENCY_QUEUE_URL: urls.EMERGENCY })).toThrow("SQS_REPORT_QUEUE_URL");
  });

  it("쓰지 않는 큐 주소가 빈 값이어도 시작하고, 필요한 큐 주소가 빈 값이면 그 키만 없다고 알린다", () => {
    // `.env.example`의 빈 줄, `--env-file`, 배포 템플릿은 키를 빈 문자열로 넣습니다.
    expect(readSqsEnv({ SQS_EMERGENCY_QUEUE_URL: "", SQS_REPORT_QUEUE_URL: urls.REPORT, SQS_ENDPOINT: "", AWS_REGION: "" }, ["REPORT"])).toEqual({
      urls: { REPORT: urls.REPORT },
    });
    const emergencyMissing = () => readSqsEnv({ SQS_EMERGENCY_QUEUE_URL: "", SQS_REPORT_QUEUE_URL: urls.REPORT }, ["EMERGENCY"]);
    expect(emergencyMissing).toThrow("환경변수를 확인해 주세요: SQS_EMERGENCY_QUEUE_URL");
    expect(emergencyMissing).not.toThrow("SQS_REPORT_QUEUE_URL");
    expect(() => readSqsEnv({ SQS_EMERGENCY_QUEUE_URL: "  ", SQS_REPORT_QUEUE_URL: urls.REPORT }, ["EMERGENCY"])).toThrow(/SQS_EMERGENCY_QUEUE_URL$/);
  });

  it("주소를 읽지 않은 큐에 보내면 AWS를 부르지 않고 QueueNotConfiguredError를 던진다", async () => {
    const client = createSqsClient({ endpoint: "http://127.0.0.1:9", region: "ap-northeast-2" });
    try {
      const gateway = createSqsGateway({ client, urls: { REPORT: urls.REPORT }, publishTimeoutSec: 1 });
      await expect(gateway.send("EMERGENCY", "{}")).rejects.toBeInstanceOf(QueueNotConfiguredError);
      await expect(gateway.receive("EMERGENCY", 1)).rejects.toThrow("SQS_EMERGENCY_QUEUE_URL");
    } finally {
      client.destroy();
    }
  });
});
