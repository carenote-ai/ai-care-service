import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";

// 통합 시험은 사람이 쓰는 로컬 구성(DB `ai_care`, 큐 `ai-care-*`, 포트 3000·3001)과 섞이지 않게 따로 씁니다.
// 같은 컨테이너(PostgreSQL·ElasticMQ·Valkey)를 쓰되 DB 이름, 큐 이름, 포트만 바꿉니다.
// 이미 `pnpm local:up`이나 `tools/demo/demo-up.sh`가 떠 있어도 그쪽 워커가 이 시험의 메시지를 가져가지 않습니다.

export const TEST_DB_NAME = "ai_care_chain_it";
export const QUEUE_PREFIX = "ai-care-chain-it";
export const TEST_API_PORT = 3100;
export const TEST_WORKER_PORT = 3101;

const SEED_SECRET_KEYS = ["SEED_ADMIN_PASSWORD", "SEED_CARE_WORKER_PASSWORD", "SEED_SOCIAL_WORKER_PASSWORD", "SEED_GUARDIAN_PASSWORD"] as const;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * `infra/local/.env.example`을 읽고 `infra/local/.env`가 있으면 그 값으로 덮습니다(compose의 env_file 순서와 같음).
 * 이미 있는 환경변수가 가장 앞섭니다.
 */
export function readLocalEnv(repoRoot: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const name of [".env.example", ".env"]) {
    const file = join(repoRoot, "infra/local", name);
    if (existsSync(file)) {
      Object.assign(merged, parseEnv(readFileSync(file, "utf8")));
    }
  }
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && key in merged) {
      merged[key] = value;
    }
  }
  return merged;
}

/** 접속 주소의 DB 이름만 바꿉니다. 이 컴퓨터가 아닌 DB를 가리키면 멈춥니다(운영 DB에 시험 DB를 만들지 않음). */
export function withDatabase(dbUrl: string, database: string): string {
  const url = new URL(dbUrl);
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(`DB_URL이 이 컴퓨터가 아닌 곳(${url.hostname})을 가리킵니다. 통합 시험은 로컬 DB에서만 돕니다`);
  }
  url.pathname = `/${database}`;
  return url.toString();
}

export function queueUrl(sqsEndpoint: string, name: string): string {
  return `${sqsEndpoint.replace(/\/+$/, "")}/000000000000/${name}`;
}

/** api·worker·시드·마이그레이션에 넘길 환경변수. 외부로 나가는 연동(119 Discord, FCM, LLM)은 모두 가짜 구현으로 둡니다. */
export function buildChildEnv(local: Record<string, string>, options: { configPath: string }): NodeJS.ProcessEnv {
  const dbUrl = local.DB_URL;
  const sqsEndpoint = local.SQS_ENDPOINT;
  if (!dbUrl || !sqsEndpoint) {
    throw new Error("infra/local/.env.example에 DB_URL·SQS_ENDPOINT가 없습니다");
  }
  const env: NodeJS.ProcessEnv = { ...process.env, ...local };
  for (const key of Object.keys(env)) {
    // 사람의 .env에 있는 실제 연동 값이 시험에서 쓰이지 않게 지웁니다.
    if (/WEBHOOK_URL$/.test(key) || key === "GOOGLE_APPLICATION_CREDENTIALS" || key === "LLM_API_KEY") {
      delete env[key];
    }
  }
  // 시험 DB의 시드 계정 비밀번호. 사람의 .env에 값이 없으면 실행마다 임의 값을 씁니다(출력하지 않음). 활동 요약 각본(#117)은 이 값으로 1차 담당자 로그인을 합니다.
  for (const key of SEED_SECRET_KEYS) {
    env[key] ||= `chain-it-${randomBytes(12).toString("base64url")}`;
  }
  env.SEED_ADMIN_EMAIL ||= "chain-it-admin@example.test";
  return {
    ...env,
    NODE_ENV: "development",
    DB_URL: withDatabase(dbUrl, TEST_DB_NAME),
    SQS_ENDPOINT: sqsEndpoint,
    SQS_EMERGENCY_QUEUE_URL: queueUrl(sqsEndpoint, `${QUEUE_PREFIX}-emergency`),
    SQS_EMERGENCY_DLQ_URL: queueUrl(sqsEndpoint, `${QUEUE_PREFIX}-emergency-dlq`),
    SQS_REPORT_QUEUE_URL: queueUrl(sqsEndpoint, `${QUEUE_PREFIX}-report`),
    SQS_REPORT_DLQ_URL: queueUrl(sqsEndpoint, `${QUEUE_PREFIX}-report-dlq`),
    API_PORT: String(TEST_API_PORT),
    WORKER_PORT: String(TEST_WORKER_PORT),
    DETECTION_CONFIG_PATH: options.configPath,
    PUSH_PROVIDER: "fake",
    MOCK_119_PROVIDER: "console",
    LLM_PROVIDER: "mock",
    EMBEDDING_PROVIDER: "mock",
    MOCK_FALL_ENABLED: "false",
    ADMIN_WEB_BASE_URL: local.ADMIN_WEB_BASE_URL || "http://localhost:5174",
  };
}
