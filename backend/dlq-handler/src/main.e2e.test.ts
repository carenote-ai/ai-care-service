import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { idempotencyKey } from "@ai-care/contracts";
import { createLogger, findForbiddenLogContent, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { escalationTimerKey } from "@ai-care/shared/escalation";
import { createEnvelope, startOutboxRuntime, type OutboxRuntime } from "@ai-care/shared/queue";

// DLQ 처리기를 실제 `main.ts`로 띄워 확인합니다(#395 완료 조건).
// - 보고서 큐 주소(`SQS_REPORT_QUEUE_URL`) 없이 `DB_URL`·긴급 큐 주소만으로 켜지고 `/health`가 200이다.
// - 아웃박스 재발송은 긴급 큐 행만 보내고 보고서 큐 행(`queue = 'REPORT'`)은 집지 않는다(`TEST_DB_URL`이 있을 때만, 임시 DB).
// - 긴급 큐 행만 집게 된 뒤에도 타이머 예약 실패 넘김(`createTimerScheduleFailureHook`)이 불려 119 전환 자리까지 간다(임시 DB).
// SQS는 이 파일의 가짜 서버(AWS JSON 프로토콜)이고, 받은 요청을 모두 기록합니다.

const DLQ_HANDLER_DIR = fileURLToPath(new URL("..", import.meta.url));
const TEST_DB_URL = process.env.TEST_DB_URL;
const START_TIMEOUT_MS = 20_000;
// 이 파일의 시험은 모두 자식 프로세스(`node --import tsx src/main.ts`)를 띄우므로 파일 전체에 이 제한시간을 씁니다(#637).
// 기동은 CPU를 쓰는 일(tsx 변환, 모듈 읽기)이라 혼자 돌면 1초 안이지만, `pnpm verify`처럼 turbo가 여러 패키지 시험을 함께 돌려
// CPU가 모자라면 5초를 넘깁니다(PR CI에서 DB 시험 2건이 5초에 끊김). Windows는 node·tsx 기동이 더 느립니다.
// vitest 기본(5초)은 위 `START_TIMEOUT_MS`(기다림 상한 20초)보다 짧습니다.
const SPAWN_TEST_TIMEOUT_MS = 60_000;
const UNREACHABLE_DB_URL = "postgres://nobody:nothing@127.0.0.1:9/none";

interface SqsCall {
  action: string;
  queueUrl: string | undefined;
}

interface FakeQueueServer {
  endpoint: string;
  calls: SqsCall[];
  /** `true`면 `SendMessage`에 500을 돌려줍니다(발행 실패 흉내). */
  failSend: boolean;
  close(): Promise<void>;
}

async function startFakeQueueServer(): Promise<FakeQueueServer> {
  const sockets = new Set<Socket>();
  const state: FakeQueueServer = { endpoint: "", calls: [], failSend: false, close: async () => undefined };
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
      state.calls.push({ action, queueUrl: typeof input.QueueUrl === "string" ? input.QueueUrl : undefined });
      if (action === "SendMessage" && state.failSend) {
        res.writeHead(500, { "content-type": "application/x-amz-json-1.0" });
        res.end(JSON.stringify({ __type: "InternalFailure", message: "fake failure" }));
        return;
      }
      const body =
        action === "SendMessage"
          ? { MD5OfMessageBody: createHash("md5").update(String(input.MessageBody ?? "")).digest("hex"), MessageId: randomUUID() }
          : {};
      res.writeHead(200, { "content-type": "application/x-amz-json-1.0" });
      res.end(JSON.stringify(body));
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  state.endpoint = `http://127.0.0.1:${port}`;
  state.close = async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return state;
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

interface RunningHandler {
  child: ChildProcess;
  port: number;
  output: string[];
  stop(): Promise<number | null>;
}

/** `main.ts`를 자식 프로세스로 띄웁니다. 부모의 환경변수는 넘기지 않고 필요한 것만 넘깁니다(로컬 `.env`의 보고서 큐 주소가 섞이지 않게). */
async function startHandler(env: Record<string, string>): Promise<RunningHandler> {
  const port = await freePort();
  const output: string[] = [];
  const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: DLQ_HANDLER_DIR,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DLQ_HANDLER_PORT: String(port), LOG_LEVEL: "debug", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return {
    child,
    port,
    output,
    async stop() {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
      }
      return exited;
    },
  };
}

async function waitFor<T>(check: () => Promise<T | undefined> | T | undefined, what: string, handler: RunningHandler): Promise<T> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const value = await check();
    if (value !== undefined) {
      return value;
    }
    if (handler.child.exitCode !== null || Date.now() > deadline) {
      throw new Error(`${what}을(를) 기다리다 멈춤. DLQ 처리기 출력:\n${handler.output.join("")}`);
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

describe("DLQ 처리기를 실제로 띄운다(긴급 큐만, #395)", { timeout: SPAWN_TEST_TIMEOUT_MS }, () => {
  let sqs: FakeQueueServer;
  let handler: RunningHandler | undefined;
  const emergencyUrl = () => `${sqs.endpoint}/000000000000/ai-care-emergency`;
  const reportUrl = () => `${sqs.endpoint}/000000000000/ai-care-report`;
  // 보고서 큐 주소는 넣지 않습니다(운영의 DLQ 처리기 배포와 같게).
  const baseEnv = () => ({
    SQS_ENDPOINT: sqs.endpoint,
    SQS_EMERGENCY_QUEUE_URL: emergencyUrl(),
    AWS_REGION: "ap-northeast-2",
    AWS_ACCESS_KEY_ID: "local", // 가짜 SQS용 더미 값
    AWS_SECRET_ACCESS_KEY: "local",
  });

  beforeAll(async () => {
    sqs = await startFakeQueueServer();
  });
  afterEach(async () => {
    await handler?.stop();
    handler = undefined;
    sqs.calls.length = 0;
    sqs.failSend = false;
  });
  afterAll(async () => {
    await sqs.close();
  });

  it("보고서 큐 주소 없이 DB_URL과 긴급 큐 주소만으로 켜지고 /health가 200이며, 종료 신호에 0으로 끝난다", async () => {
    for (const report of [undefined, ""]) {
      handler = await startHandler({ ...baseEnv(), ...(report === undefined ? {} : { SQS_REPORT_QUEUE_URL: report }), DB_URL: UNREACHABLE_DB_URL });
      const running = handler;
      expect(await waitFor(async () => ((await healthStatus(running.port)) === 200 ? 200 : undefined), "/health 200", running)).toBe(200);
      expect(running.output.join("")).not.toContain("SQS_REPORT_QUEUE_URL");
      expectGracefulExit(await running.stop());
      handler = undefined;
    }
  });

  it("REDIS_URL이 없으면 주기 점검과 상태를 볼 수 없음 감시를 켜지 않고 로그를 남긴다 (#1152)", async () => {
    handler = await startHandler({ ...baseEnv(), DB_URL: UNREACHABLE_DB_URL });
    const running = handler;
    expect(await waitFor(async () => ((await healthStatus(running.port)) === 200 ? 200 : undefined), "/health 200", running)).toBe(200);
    await waitFor(() => (running.output.join("").includes("상태를 볼 수 없음 감시를 켜지 않음") ? true : undefined), "감시를 켜지 않는다는 로그", running);
  });

  it("/metrics가 필수 지표를 Prometheus 형식으로 내고, 출력 로그에 금지 항목이 없다 (#168)", async () => {
    const dbPassword = "pw-must-not-log-dlq-7f3";
    handler = await startHandler({ ...baseEnv(), DB_URL: `postgres://nobody:${dbPassword}@127.0.0.1:9/none` });
    const running = handler;
    expect(await waitFor(async () => ((await healthStatus(running.port)) === 200 ? 200 : undefined), "/health 200", running)).toBe(200);
    const res = await fetch(`http://127.0.0.1:${running.port}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    const text = await res.text();
    for (const name of ["ws_active_connections", "http_requests_total", "http_request_duration_seconds", "report_jobs_pending"]) {
      expect(text).toMatch(new RegExp(`^# TYPE ${name} `, "m"));
    }
    expect(text).toMatch(/^http_requests_total\{method="GET",route="\/health",status_code="200"\} \d+$/m);
    expectGracefulExit(await running.stop());
    handler = undefined;
    expect(findForbiddenLogContent(running.output.join(""), [dbPassword])).toEqual([]);
  });

  describe.skipIf(!TEST_DB_URL)("아웃박스 재발송(임시 DB)", () => {
    const logger = createLogger({ service: "test", write: () => undefined });
    const config = loadConfig();
    const dbName = `dlq_e2e_${randomUUID().replaceAll("-", "")}`;
    let admin: OutboxRuntime;
    let temp: OutboxRuntime;
    let tempDbUrl: string;

    // DLQ 처리기는 `pg`를 직접 쓰지 않으므로 아웃박스 런타임의 연결로 임시 DB를 만들고 지웁니다(보내는 큐 없음, 재발송 끔).
    const runtimeFor = (dbUrl: string) =>
      startOutboxRuntime({ logger, config, env: { DB_URL: dbUrl, SQS_EMERGENCY_QUEUE_URL: "http://127.0.0.1:9/unused" }, queues: ["EMERGENCY"], publishQueues: [] });

    beforeAll(async () => {
      admin = runtimeFor(TEST_DB_URL as string);
      await admin.pool.query(`CREATE DATABASE ${dbName}`);
      const url = new URL(TEST_DB_URL as string);
      url.pathname = `/${dbName}`;
      tempDbUrl = url.toString();
      temp = runtimeFor(tempDbUrl);
      await migrateUp(temp.pool);
    });
    afterAll(async () => {
      await temp?.close();
      await admin?.pool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin?.close();
    });

    /** 재발송 대상이 되도록 만든 지 1시간 지난 행을 넣습니다. */
    async function insertOutboxRow(queue: "EMERGENCY" | "REPORT", envelope: ReturnType<typeof createEnvelope>, publishAttempts = 0): Promise<string> {
      const [row] = await temp.db
        .insert(schema.outboxMessages)
        .values({ queue, messageType: envelope.type, envelope, publishAttempts, createdAt: new Date(Date.now() - 60 * 60 * 1000) })
        .returning({ id: schema.outboxMessages.id });
      return row!.id;
    }

    async function outboxRow(id: string): Promise<{ published: boolean; publish_attempts: number }> {
      const result = await temp.pool.query<{ published: boolean; publish_attempts: number }>(
        "SELECT published_at IS NOT NULL AS published, publish_attempts FROM outbox_messages WHERE id = $1",
        [id],
      );
      return result.rows[0]!;
    }

    function reportRow() {
      const recipientId = randomUUID();
      return createEnvelope({
        type: "REPORT_GENERATE",
        idempotencyKey: idempotencyKey.reportGenerateDaily(recipientId, "2026-12-09", 1),
        traceId: `trace-${randomUUID()}`,
        payload: { reportType: "DAILY", recipientId, date: "2026-12-09", revision: 1 },
      });
    }

    it("긴급 큐 행은 보내고, 보고서 큐 행은 집지 않는다(발행 시도·SQS 호출 모두 없음)", async () => {
      // 사건이 없는 타이머라 넘김이 불려도 아무것도 하지 않습니다. 여기서는 보내기만 봅니다.
      const incidentId = randomUUID();
      const dueAt = new Date(Date.now() + 60_000).toISOString();
      const emergencyId = await insertOutboxRow(
        "EMERGENCY",
        createEnvelope({
          type: "ESCALATION_TIMER",
          idempotencyKey: escalationTimerKey(incidentId, 1, "READ"),
          traceId: `trace-${randomUUID()}`,
          incidentId,
          payload: { step: 1, phase: "READ", seq: 0, dueAt },
        }),
      );
      const reportId = await insertOutboxRow("REPORT", reportRow());

      handler = await startHandler({ ...baseEnv(), DB_URL: tempDbUrl });
      const running = handler;
      await waitFor(async () => ((await outboxRow(emergencyId)).published ? true : undefined), "긴급 큐 행 발행", running);
      // 재발송이 한 번 더 돌 시간(poll_interval_sec)을 기다린 뒤에도 보고서 큐 행은 그대로입니다.
      await new Promise((resolve) => setTimeout(resolve, (config.outbox.poll_interval_sec + 1) * 1000));

      expect(await outboxRow(reportId)).toEqual({ published: false, publish_attempts: 0 });
      const sends = sqs.calls.filter((c) => c.action === "SendMessage");
      expect(sends.length).toBeGreaterThan(0);
      expect(new Set(sends.map((c) => c.queueUrl))).toEqual(new Set([emergencyUrl()]));
      expect(sqs.calls.filter((c) => c.queueUrl === reportUrl())).toHaveLength(0);
      expectGracefulExit(await running.stop());
    });

    it("긴급 큐 타이머 행의 발행이 정한 횟수만큼 실패하면 타이머 예약 실패 넘김이 불려 119 전환 자리까지 가고, 보고서 큐 행은 횟수가 늘지 않는다", async () => {
      // 2단계 조치 타이머가 지금 타이머인 사건. 예약이 계속 실패하면 119로 넘겨야 합니다(F-ESC-02 7번, #103·#104).
      const [agency] = await temp.db
        .insert(schema.agencies)
        .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
        .returning();
      const [recipient] = await temp.db
        .insert(schema.recipients)
        .values({
          recipientCode: `R-${randomUUID()}`,
          name: "테스트 대상자",
          birthDate: "1940-01-01",
          gender: "F",
          addressRegion: "서울특별시 종로구 테스트동",
          addressDetailEnc: "test-only",
          phoneEnc: "test-only",
          agencyId: agency!.id,
          careGroup: "GENERAL",
          benefitType: "BASIC",
          isSpecializedSupport: false,
          serviceStartDate: "2026-12-01",
          emergencyContactsEnc: "test-only",
          healthNotesEnc: "test-only",
          sleepStart: "22:00",
          sleepEnd: "06:00",
          isGuardianAlertEnabled: true,
          status: "ACTIVE",
        })
        .returning();
      const now = new Date((await temp.pool.query<{ now: Date }>("SELECT now() AS now")).rows[0]!.now);
      const dueAt = new Date(now.getTime() + 10 * 60_000);
      const [incident] = await temp.db
        .insert(schema.incidents)
        .values({
          displayNo: `FALL-20261209-${randomUUID().slice(0, 8)}`,
          recipientId: recipient!.id,
          type: "FALL",
          status: "NOTIFYING_2ND",
          escalationMode: "CHAIN",
          isTest: true,
          traceId: `trace-${randomUUID()}`,
          sourceEventId: randomUUID(),
          detectedAt: now,
          receivedAt: now,
          score: 85,
          currentStep: 2,
          timerPhase: "ACTION",
          timerDueAt: dueAt,
        })
        .returning();
      const lastTry = config.alert.send_retry_count - 1;
      const timerId = await insertOutboxRow(
        "EMERGENCY",
        createEnvelope({
          type: "ESCALATION_TIMER",
          idempotencyKey: escalationTimerKey(incident!.id, 2, "ACTION"),
          traceId: incident!.traceId,
          incidentId: incident!.id,
          payload: { step: 2, phase: "ACTION", seq: 0, dueAt: dueAt.toISOString() },
        }),
        lastTry,
      );
      const reportId = await insertOutboxRow("REPORT", reportRow(), lastTry);

      sqs.failSend = true;
      // 119 접수 함수(`_enc` 키·관리자 웹 주소)는 넣지 않습니다. 넘김이 119 전환 함수까지 오면 "켜져 있지 않아" 로그를 남깁니다.
      handler = await startHandler({ ...baseEnv(), DB_URL: tempDbUrl });
      const running = handler;
      // 넘김 함수는 119 전환 함수의 "켜져 있지 않아" 로그를 남긴 뒤에 "타이머 예약 실패 처리" 로그를 남깁니다(`createTimerScheduleFailureHook`).
      // 앞 로그만 기다리면 CPU가 바쁠 때 뒤 로그가 아직 출력에 오지 않아 흔들립니다(#1006). 그래서 뒤 로그를 기다린 뒤 둘 다 확인합니다.
      const lines = () => running.output.join("").split("\n");
      const handled = await waitFor(
        () => lines().find((line) => line.includes("타이머 예약 실패 처리") && line.includes(incident!.id)),
        "타이머 예약 실패 넘김의 처리 로그",
        running,
      );
      expect(handled).toBeDefined();
      const escalated = lines().find((line) => line.includes("119 접수 함수가 켜져 있지 않아") && line.includes(incident!.id));
      expect(escalated).toBeDefined();
      expect((await outboxRow(timerId)).publish_attempts).toBeGreaterThanOrEqual(config.alert.send_retry_count);
      // 보고서 큐 행은 집지 않으므로 실패 횟수가 늘지 않고 넘김도 불리지 않습니다.
      expect(await outboxRow(reportId)).toEqual({ published: false, publish_attempts: lastTry });
      expect(sqs.calls.filter((c) => c.queueUrl === reportUrl())).toHaveLength(0);
      expectGracefulExit(await running.stop());
    });
  });
});
