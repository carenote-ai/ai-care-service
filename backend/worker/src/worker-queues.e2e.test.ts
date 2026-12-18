import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { idempotencyKey } from "@ai-care/contracts";
import { createLogger, findForbiddenLogContent, loadConfig } from "@ai-care/shared";
import { migrateUp } from "@ai-care/shared/db";
import { createEnvelope, startOutboxRuntime, type OutboxRuntime } from "@ai-care/shared/queue";

// 정기 워커(`WORKER_QUEUES=report`)를 실제 `main.ts`로 띄워 확인합니다(#357 완료 조건).
// - 긴급 큐 주소(`SQS_EMERGENCY_QUEUE_URL`) 없이 켜지고 `/health`가 200이다.
// - 긴급 큐에 대한 SQS 호출(받기·보내기·지우기)이 한 번도 없다.
// - 보고서 큐 메시지를 받아 처리하고 지운다(`TEST_DB_URL`이 있을 때만, 임시 DB).
// SQS는 이 파일의 가짜 서버(AWS JSON 프로토콜)이고, 받은 요청을 모두 기록합니다.

const WORKER_DIR = fileURLToPath(new URL("..", import.meta.url));
const TEST_DB_URL = process.env.TEST_DB_URL;
const START_TIMEOUT_MS = 20_000;
// 이 파일의 시험은 모두 자식 프로세스(`node --import tsx src/main.ts`)를 띄우므로 파일 전체에 이 제한시간을 씁니다(#637).
// 기동은 CPU를 쓰는 일(tsx 변환, 모듈 읽기)이라 혼자 돌면 1초 안이지만, `pnpm verify`처럼 turbo가 여러 패키지 시험을 함께 돌려
// CPU가 모자라면 한 번 띄우는 데 5초를 넘깁니다. Windows는 node·tsx 기동이 더 느립니다. vitest 기본(5초)은 위 `START_TIMEOUT_MS`보다 짧습니다.
const SPAWN_TEST_TIMEOUT_MS = 60_000;

interface SqsCall {
  action: string;
  queueUrl: string | undefined;
}

interface FakeQueueServer {
  endpoint: string;
  calls: SqsCall[];
  /** 다음 `ReceiveMessage`에 한 번 돌려줄 메시지 */
  offer(queueUrl: string, body: string): { receiptHandle: string };
  close(): Promise<void>;
}

async function startFakeQueueServer(): Promise<FakeQueueServer> {
  const calls: SqsCall[] = [];
  const pending = new Map<string, { body: string; receiptHandle: string }[]>();
  const sockets = new Set<Socket>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const action = String(req.headers["x-amz-target"] ?? "").split(".").pop() ?? "";
      let input: Record<string, unknown> = {};
      try {
        input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        // 빈 입력으로 기록합니다.
      }
      const queueUrl = typeof input.QueueUrl === "string" ? input.QueueUrl : undefined;
      calls.push({ action, queueUrl });
      const reply = (body: object): void => {
        res.writeHead(200, { "content-type": "application/x-amz-json-1.0" });
        res.end(JSON.stringify(body));
      };
      if (action === "ReceiveMessage") {
        const next = queueUrl ? pending.get(queueUrl)?.shift() : undefined;
        if (!next) {
          // 롱 폴링 흉내: 잠깐 기다렸다 빈 응답을 줍니다.
          setTimeout(() => reply({}), 100);
          return;
        }
        reply({
          Messages: [
            {
              MessageId: randomUUID(),
              ReceiptHandle: next.receiptHandle,
              Body: next.body,
              MD5OfBody: createHash("md5").update(next.body).digest("hex"),
              Attributes: { ApproximateReceiveCount: "1" },
            },
          ],
        });
        return;
      }
      if (action === "GetQueueAttributes") {
        // 대기 중인 보고서 작업 수(`report_jobs_pending`, #168): 지금 쌓아 둔 메시지 수를 돌려줍니다.
        reply({ Attributes: { ApproximateNumberOfMessages: String(queueUrl ? (pending.get(queueUrl)?.length ?? 0) : 0) } });
        return;
      }
      if (action === "SendMessage") {
        const body = String(input.MessageBody ?? "");
        reply({ MD5OfMessageBody: createHash("md5").update(body).digest("hex"), MessageId: randomUUID() });
        return;
      }
      reply({});
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    calls,
    offer(queueUrl, body) {
      const receiptHandle = `rh-${randomUUID()}`;
      pending.set(queueUrl, [...(pending.get(queueUrl) ?? []), { body, receiptHandle }]);
      return { receiptHandle };
    },
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/**
 * 종료 신호(SIGTERM) 뒤 종료 코드가 0인지 확인합니다.
 * Windows의 SIGTERM은 강제 종료라 `main.ts`의 종료 처리기가 불리지 않고 `code: null`로 끝남. 정상 종료 확인은 Linux·macOS에서 함.
 */
function expectGracefulExit(code: number | null): void {
  if (process.platform === "win32") {
    return;
  }
  expect(code).toBe(0);
}

interface RunningWorker {
  child: ChildProcess;
  port: number;
  output: string[];
  /** 스스로 끝날 때의 종료 코드 */
  exited: Promise<number | null>;
  stop(): Promise<number | null>;
}

/** `main.ts`를 자식 프로세스로 띄웁니다. 부모의 환경변수는 넘기지 않고 필요한 것만 넘깁니다(로컬 `.env`의 긴급 큐 주소가 섞이지 않게). */
async function startWorker(env: Record<string, string>): Promise<RunningWorker> {
  const port = await freePort();
  const output: string[] = [];
  const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: WORKER_DIR,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", WORKER_PORT: String(port), LOG_LEVEL: "debug", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return {
    child,
    port,
    output,
    exited,
    async stop() {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
      }
      return exited;
    },
  };
}

async function waitFor<T>(check: () => Promise<T | undefined> | T | undefined, what: string, worker: RunningWorker): Promise<T> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const value = await check();
    if (value !== undefined) {
      return value;
    }
    if (worker.child.exitCode !== null || Date.now() > deadline) {
      throw new Error(`${what}을(를) 기다리다 멈춤. 워커 출력:\n${worker.output.join("")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function healthStatus(port: number): Promise<number | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    return res.status;
  } catch {
    return undefined;
  }
}

describe("정기 워커(WORKER_QUEUES=report)를 실제로 띄운다", { timeout: SPAWN_TEST_TIMEOUT_MS }, () => {
  let sqs: FakeQueueServer;
  let worker: RunningWorker | undefined;
  const reportUrl = () => `${sqs.endpoint}/000000000000/ai-care-report`;
  const emergencyUrl = () => `${sqs.endpoint}/000000000000/ai-care-emergency`;
  const baseEnv = () => ({
    WORKER_QUEUES: "report",
    SQS_ENDPOINT: sqs.endpoint,
    SQS_REPORT_QUEUE_URL: reportUrl(),
    // 긴급 큐 주소도 같은 가짜 서버로 넣어 둡니다. 코드가 긴급 큐를 부르면 로컬 오류로 끝나지 않고 서버에 기록되어 시험이 잡습니다.
    SQS_EMERGENCY_QUEUE_URL: emergencyUrl(),
    AWS_REGION: "ap-northeast-2",
    AWS_ACCESS_KEY_ID: "local", // 가짜 SQS용 더미 값
    AWS_SECRET_ACCESS_KEY: "local",
    S3_ENDPOINT: "http://127.0.0.1:9",
    S3_BUCKET: "ai-care-data",
    S3_FORCE_PATH_STYLE: "true",
    LLM_PROVIDER: "mock",
  });

  beforeAll(async () => {
    sqs = await startFakeQueueServer();
  });
  afterEach(async () => {
    await worker?.stop();
    worker = undefined;
    sqs.calls.length = 0;
  });
  afterAll(async () => {
    await sqs.close();
  });

  it("긴급 큐 주소가 있어도 긴급 큐는 한 번도 부르지 않고, /health가 200이며 SQS 호출은 모두 보고서 큐에만 간다", async () => {
    // 메시지가 없으면 DB에 닿지 않습니다. 접속되지 않는 주소를 둡니다.
    worker = await startWorker({ ...baseEnv(), DB_URL: "postgres://nobody:nothing@127.0.0.1:9/none" });
    const running = worker;
    expect(await waitFor(async () => ((await healthStatus(running.port)) === 200 ? 200 : undefined), "/health 200", running)).toBe(200);
    await waitFor(() => (sqs.calls.filter((c) => c.action === "ReceiveMessage").length >= 2 ? true : undefined), "보고서 큐 받기", running);

    expect(sqs.calls.length).toBeGreaterThan(0);
    expect(new Set(sqs.calls.map((c) => c.queueUrl))).toEqual(new Set([reportUrl()]));
    expect(sqs.calls.filter((c) => c.queueUrl === emergencyUrl())).toHaveLength(0);
    expect(running.output.join("")).toContain("정기 워커 시작");
    expectGracefulExit(await running.stop());
  });

  it("/metrics가 필수 지표와 대기 중인 보고서 작업 수를 Prometheus 형식으로 내고, 출력 로그에 금지 항목이 없다 (#168)", async () => {
    const dbPassword = "pw-must-not-log-worker-7f3";
    worker = await startWorker({ ...baseEnv(), DB_URL: `postgres://nobody:${dbPassword}@127.0.0.1:9/none` });
    const running = worker;
    expect(await waitFor(async () => ((await healthStatus(running.port)) === 200 ? 200 : undefined), "/health 200", running)).toBe(200);
    const res = await fetch(`http://127.0.0.1:${running.port}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    const text = await res.text();
    for (const name of ["ws_active_connections", "http_requests_total", "http_request_duration_seconds", "report_jobs_pending"]) {
      expect(text).toMatch(new RegExp(`^# TYPE ${name} `, "m"));
    }
    // 가짜 SQS는 쌓인 메시지가 없어 0입니다. 값은 보고서 큐에 물어 온 것입니다(아래 GetQueueAttributes 호출).
    expect(text).toMatch(/^report_jobs_pending 0$/m);
    expect(text).not.toContain("metrics_collect_failures_total{");
    expect(sqs.calls.some((c) => c.action === "GetQueueAttributes" && c.queueUrl === reportUrl())).toBe(true);
    expectGracefulExit(await running.stop());
    expect(findForbiddenLogContent(running.output.join(""), [dbPassword])).toEqual([]);
  });

  it("긴급 큐 주소가 없거나 빈 값이어도 켜지고 /health가 200이다", async () => {
    for (const emergency of [undefined, ""]) {
      const env = Object.fromEntries(Object.entries(baseEnv()).filter(([key]) => key !== "SQS_EMERGENCY_QUEUE_URL"));
      worker = await startWorker({ ...env, ...(emergency === undefined ? {} : { SQS_EMERGENCY_QUEUE_URL: emergency }), DB_URL: "postgres://nobody:nothing@127.0.0.1:9/none" });
      const running = worker;
      expect(await waitFor(async () => ((await healthStatus(running.port)) === 200 ? 200 : undefined), "/health 200", running)).toBe(200);
      expectGracefulExit(await running.stop());
      worker = undefined;
    }
  });

  it("보고서 소비자를 켜지 못하면 켜지지 않고, 이유(버킷 없음·S3 설정 틀림)를 나눠 남긴다", async () => {
    const cases = [
      { env: { S3_BUCKET: "" }, key: '"key":"S3_BUCKET"' },
      { env: { S3_FORCE_PATH_STYLE: "maybe" }, key: '"key":"S3_*"' },
    ];
    for (const { env, key } of cases) {
      worker = await startWorker({ ...baseEnv(), ...env, DB_URL: "postgres://nobody:nothing@127.0.0.1:9/none" });
      expect(await worker.exited).toBe(1);
      const errorLine = worker.output.join("").split("\n").find((line) => line.includes("보고서 큐 소비자를 켜지 못해 워커를 켜지 않음"));
      expect(errorLine).toContain(key);
      worker = undefined;
    }
  });

  it("알 수 없는 값이면 키 이름과 허용값을 남기고 켜지지 않는다", async () => {
    worker = await startWorker({ ...baseEnv(), WORKER_QUEUES: "foo", DB_URL: "postgres://nobody:nothing@127.0.0.1:9/none" });
    expect(await worker.exited).toBe(1);
    const log = worker.output.join("");
    expect(log).toContain('"key":"WORKER_QUEUES"');
    expect(log).toContain('"allowed":"emergency, report"');
    expect(log).not.toContain("foo");
    expect(sqs.calls).toHaveLength(0);
  });

  describe.skipIf(!TEST_DB_URL)("보고서 큐 메시지 처리(임시 DB)", () => {
    const logger = createLogger({ service: "test", write: () => undefined });
    const config = loadConfig();
    const dbName = `wq_e2e_${randomUUID().replaceAll("-", "")}`;
    let admin: OutboxRuntime;
    let tempDbUrl: string;

    // 워커는 `pg`를 직접 쓰지 않으므로 아웃박스 런타임의 연결로 임시 DB를 만들고 지웁니다(보내는 큐 없음, 재발송 끔).
    const runtimeFor = (dbUrl: string) =>
      startOutboxRuntime({ logger, config, env: { DB_URL: dbUrl, SQS_REPORT_QUEUE_URL: "http://127.0.0.1:9/unused" }, queues: ["REPORT"], publishQueues: [] });

    beforeAll(async () => {
      admin = runtimeFor(TEST_DB_URL as string);
      await admin.pool.query(`CREATE DATABASE ${dbName}`);
      const url = new URL(TEST_DB_URL as string);
      url.pathname = `/${dbName}`;
      tempDbUrl = url.toString();
      const temp = runtimeFor(tempDbUrl);
      try {
        await migrateUp(temp.pool);
      } finally {
        await temp.close();
      }
    });
    afterAll(async () => {
      await admin?.pool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin?.close();
    });

    it("REPORT_GENERATE를 받아 처리하고(중복 방지 키 기록) 보고서 큐에서 지운다. 긴급 큐는 부르지 않는다", async () => {
      // 없는 대상자라 처리기는 건너뛰기(SKIP)로 끝나지만, 받기 → 처리기 → 키 기록 → 지우기 경로를 모두 지납니다.
      const recipientId = randomUUID();
      const key = idempotencyKey.reportGenerateDaily(recipientId, "2026-12-08", 1);
      const message = createEnvelope({
        type: "REPORT_GENERATE",
        idempotencyKey: key,
        traceId: `trace-${randomUUID()}`,
        payload: { reportType: "DAILY", recipientId, date: "2026-12-08", revision: 1 },
      });
      sqs.offer(reportUrl(), JSON.stringify(message));

      worker = await startWorker({ ...baseEnv(), DB_URL: tempDbUrl });
      const running = worker;
      await waitFor(() => (sqs.calls.some((c) => c.action === "DeleteMessage") ? true : undefined), "보고서 메시지 삭제", running);

      const check = runtimeFor(tempDbUrl);
      try {
        const rows = await check.pool.query<{ message_type: string }>("SELECT message_type FROM processed_messages WHERE idempotency_key = $1", [key]);
        expect(rows.rows).toEqual([{ message_type: "REPORT_GENERATE" }]);
      } finally {
        await check.close();
      }
      expect(sqs.calls.filter((c) => c.action === "DeleteMessage").map((c) => c.queueUrl)).toEqual([reportUrl()]);
      expect(sqs.calls.filter((c) => c.queueUrl === emergencyUrl())).toHaveLength(0);
      expectGracefulExit(await running.stop());
    });
  });
});
