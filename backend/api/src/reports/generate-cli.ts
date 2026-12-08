// `pnpm --filter @ai-care/api report:generate -- --recipient TEST-S01 --date 2026-12-09`
// 대상자와 날짜를 받아 `REPORT_GENERATE`를 보고서 큐에 넣고 끝냅니다(이슈 #116 중간발표 범위 1번). 보고서는 워커의 보고서 큐 소비자가 만듭니다.
// 로컬 개발 환경 전용입니다. `DB_URL`과 `SQS_*`는 `infra/local/.env`(없으면 `.env.example`)에서 읽습니다. 비밀값은 출력하지 않습니다.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createLogger, loadConfig } from "@ai-care/shared";
import { startOutboxRuntime } from "@ai-care/shared/queue";
import { GenerateArgsError, generateDailyReport, parseGenerateArgs } from "./generate.js";

const log = createLogger({ service: "api-report-generate" });

// 이미 설정된 환경변수를 덮지 않으므로, 먼저 읽은 `.env`가 `.env.example`보다 앞섭니다(`db:seed`와 같은 순서).
for (const name of [".env", ".env.example"]) {
  const file = fileURLToPath(new URL(`../../../../infra/local/${name}`, import.meta.url));
  if (existsSync(file)) {
    process.loadEnvFile(file);
  }
}

async function main(): Promise<void> {
  if (process.env.NODE_ENV === "production") {
    throw new Error("운영 환경에서는 이 명령을 실행하지 않습니다.");
  }
  const args = parseGenerateArgs(process.argv.slice(2));
  const runtime = startOutboxRuntime({ logger: log, config: loadConfig() });
  try {
    const result = await generateDailyReport(runtime, args);
    log.info("REPORT_GENERATE를 보고서 큐에 넣었습니다", { date: args.date, revision: args.revision, idempotencyKey: result.idempotencyKey, traceId: result.traceId });
  } finally {
    await runtime.close();
  }
}

try {
  await main();
} catch (err) {
  if (err instanceof GenerateArgsError) {
    log.error(err.message);
  } else {
    log.error("일일 리포트 생성 메시지를 넣지 못했습니다", { err: err instanceof Error ? err.message : String(err) });
  }
  process.exitCode = 1;
}
