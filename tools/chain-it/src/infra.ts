import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { QUEUE_PREFIX, TEST_DB_NAME, withDatabase } from "./env.js";

// 시험 환경 준비: 의존 컨테이너, 공통 패키지 빌드, 시험 DB, 시험 큐, api·worker 띄우기.

/** 명령을 돌리고 실패하면 멈춥니다. 출력은 로그 파일에만 남기고, 실패하면 파일 위치를 알려 줍니다. */
export function runStep(title: string, command: string, args: readonly string[], options: { cwd: string; env?: NodeJS.ProcessEnv; logFile: string }): void {
  process.stdout.write(`[준비] ${title}… `);
  const result = spawnSync(command, args, { cwd: options.cwd, env: options.env ?? process.env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const log = createWriteStream(options.logFile, { flags: "a" });
  log.write(`\n$ ${command} ${args.join(" ")}\n${result.stdout ?? ""}${result.stderr ?? ""}`);
  log.end();
  if (result.error || result.status !== 0) {
    process.stdout.write("실패\n");
    throw new Error(`${title} 실패. 로그: ${options.logFile}`);
  }
  process.stdout.write("끝\n");
}

/** 시험 DB를 지우고 새로 만듭니다. 이 도구가 만든 이름(`ai_care_chain_it`)만 지웁니다. */
export async function recreateTestDatabase(adminDbUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: withDatabase(adminDbUrl, new URL(adminDbUrl).pathname.slice(1) || "postgres") });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS ${TEST_DB_NAME} WITH (FORCE)`);
    await client.query(`CREATE DATABASE ${TEST_DB_NAME}`);
  } finally {
    await client.end();
  }
}

async function sqsAction(endpoint: string, params: Record<string, string>): Promise<string> {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`ElasticMQ ${params.Action ?? ""} 실패(HTTP ${response.status})`);
  }
  return text;
}

function queueAttributes(attributes: Record<string, string>): Record<string, string> {
  const params: Record<string, string> = {};
  Object.entries(attributes).forEach(([name, value], index) => {
    params[`Attribute.${index + 1}.Name`] = name;
    params[`Attribute.${index + 1}.Value`] = value;
  });
  return params;
}

/**
 * 시험 큐 4개를 만들고 비웁니다. 가시성·DLQ는 `infra/local/elasticmq.conf`의 `ai-care-*` 큐와 같게 둡니다.
 * 이미 있으면 만들기는 그대로 지나가고, 지난 시험에서 남은 메시지는 비웁니다.
 */
export async function prepareQueues(sqsEndpoint: string): Promise<void> {
  const endpoint = sqsEndpoint.replace(/\/+$/, "") + "/";
  const arn = (name: string) => `arn:aws:sqs:elasticmq:000000000000:${name}`;
  const plan: Array<{ name: string; attributes: Record<string, string> }> = [
    { name: `${QUEUE_PREFIX}-emergency-dlq`, attributes: { VisibilityTimeout: "300" } },
    { name: `${QUEUE_PREFIX}-report-dlq`, attributes: { VisibilityTimeout: "300" } },
    {
      name: `${QUEUE_PREFIX}-emergency`,
      attributes: { VisibilityTimeout: "30", RedrivePolicy: JSON.stringify({ deadLetterTargetArn: arn(`${QUEUE_PREFIX}-emergency-dlq`), maxReceiveCount: "3" }) },
    },
    {
      name: `${QUEUE_PREFIX}-report`,
      attributes: { VisibilityTimeout: "300", RedrivePolicy: JSON.stringify({ deadLetterTargetArn: arn(`${QUEUE_PREFIX}-report-dlq`), maxReceiveCount: "3" }) },
    },
  ];
  for (const queue of plan) {
    await sqsAction(endpoint, { Action: "CreateQueue", QueueName: queue.name, ...queueAttributes(queue.attributes) });
    await sqsAction(endpoint, { Action: "PurgeQueue", QueueUrl: `${endpoint}000000000000/${queue.name}` });
  }
}

/** 시험 큐 하나에 메시지 한 건을 넣습니다(활동 요약 각본이 일일 리포트 생성을 바로 부를 때, #117). */
export async function sendQueueMessage(sqsEndpoint: string, queueName: string, body: string): Promise<void> {
  const endpoint = sqsEndpoint.replace(/\/+$/, "") + "/";
  await sqsAction(endpoint, { Action: "SendMessage", QueueUrl: `${endpoint}000000000000/${queueName}`, MessageBody: body });
}

export interface Service {
  name: string;
  child: ChildProcess;
  logFile: string;
}

/** 서비스 하나를 띄웁니다. 자식까지 함께 끄도록 프로세스 묶음으로 띄웁니다. */
export function startService(name: string, packageName: string, options: { cwd: string; env: NodeJS.ProcessEnv; logDir: string }): Service {
  const logFile = join(options.logDir, `${name}.log`);
  const log = createWriteStream(logFile, { flags: "w" });
  // `pnpm dev`는 tsx watch라 파일이 바뀌면 다시 켜집니다. 시험에서는 watch 없이 한 번만 띄웁니다.
  const child = spawn("pnpm", ["--filter", packageName, "exec", "tsx", "--env-file=../../infra/local/.env.example", "src/main.ts"], {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  return { name, child, logFile };
}

export async function stopService(service: Service): Promise<void> {
  if (service.child.exitCode !== null || service.child.pid === undefined) {
    return;
  }
  const exited = new Promise<void>((resolve) => service.child.once("exit", () => resolve()));
  try {
    process.kill(-service.child.pid, "SIGTERM");
  } catch {
    return;
  }
  const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 10_000).unref());
  if ((await Promise.race([exited, timeout])) === "timeout") {
    try {
      process.kill(-service.child.pid, "SIGKILL");
    } catch {
      // 이미 꺼짐
    }
  }
}

/** `/health`가 200을 줄 때까지 기다립니다. 그 전에 프로세스가 꺼지면 바로 멈춥니다. */
export async function waitHealthy(service: Service, url: string, timeoutSec: number): Promise<void> {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    if (service.child.exitCode !== null) {
      throw new Error(`${service.name}가 켜지다 꺼졌습니다. 로그: ${service.logFile}`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (response.ok) {
        return;
      }
    } catch {
      // 아직 안 뜸
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${service.name}가 ${timeoutSec}초 안에 뜨지 않았습니다. 로그: ${service.logFile}`);
}
