import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import { buildChainTestConfig, CHAIN_TIMINGS, OFFLINE_TIMINGS } from "./config.js";
import { buildChildEnv, readLocalEnv, TEST_API_PORT, TEST_DB_NAME, TEST_WORKER_PORT } from "./env.js";
import { prepareQueues, recreateTestDatabase, runStep, startService, stopService, waitHealthy, type Service } from "./infra.js";
import { ACTIVITY_SCENARIOS } from "./activity.js";
import { describeIncident, loadSeedTarget, SCENARIOS as CHAIN_SCENARIOS, type ScenarioContext } from "./scenarios.js";

// 긴급 체인 통합 시험 (이슈 #110, 명세 02 F-OPS-06·08). 저장소 루트에서 `pnpm test:chain`.
// 1) 의존 컨테이너(PostgreSQL·Valkey·ElasticMQ)를 띄우고 공통 패키지를 빌드합니다.
// 2) 시험 DB(`ai_care_chain_it`)를 새로 만들어 마이그레이션·시드를 넣고, 시험 큐(`ai-care-chain-it-*`)를 만듭니다.
// 3) 시계를 당긴 설정 사본으로 api(3100)·worker(3101)를 띄웁니다.
// 4) 각본(Swagger, 끊김, 무응답, 회복, 활동 요약 1시간·하루치 #117)을 차례로 돌리고, 실패하면 사건 이력이나 어긋난 곳을 보여 줍니다.

/** 활동 요약 각본은 체인 각본과 서로 영향을 주지 않아 맨 뒤에 둡니다. */
const SCENARIOS = [...CHAIN_SCENARIOS, ...ACTIVITY_SCENARIOS];

const USAGE = `사용법: pnpm test:chain [--only 이름,이름] [--skip-build]
  --only        돌릴 각본만 (${SCENARIOS.map((s) => s.name).join(", ")})
  --skip-build  공통 패키지 빌드를 건너뜀(방금 빌드했을 때)`;

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function parseCommandLine() {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: { only: { type: "string" }, "skip-build": { type: "boolean", default: false }, help: { type: "boolean", default: false } },
  });
  const names = values.only ? values.only.split(",").map((n) => n.trim()).filter(Boolean) : SCENARIOS.map((s) => s.name);
  const unknown = names.filter((n) => !SCENARIOS.some((s) => s.name === n));
  if (unknown.length > 0) {
    throw new Error(`없는 각본: ${unknown.join(", ")}\n${USAGE}`);
  }
  return { names, isSkipBuild: values["skip-build"], isHelp: values.help };
}

async function main(): Promise<number> {
  const options = parseCommandLine();
  if (options.isHelp) {
    console.log(USAGE);
    return 0;
  }
  const logDir = join(tmpdir(), "carenote-chain-it");
  mkdirSync(logDir, { recursive: true });
  const setupLog = join(logDir, "setup.log");
  writeFileSync(setupLog, "");

  const local = readLocalEnv(repoRoot);
  const configPath = join(logDir, "detection.chain-it.yaml");
  writeFileSync(configPath, buildChainTestConfig(readFileSync(join(repoRoot, "config/detection.yaml"), "utf8")));
  const env = buildChildEnv(local, { configPath });

  console.log(`[준비] 로그 폴더: ${logDir}`);
  console.log(
    `[준비] 시험 설정: 1·2차 확인 대기 ${CHAIN_TIMINGS.read_timeout_sec}초, 재확인 ${CHAIN_TIMINGS.recheck_sec}초, 끊김 기준 ${OFFLINE_TIMINGS.offline_threshold_sec}초 (사본 ${configPath})`,
  );
  // `--no-recreate`: 이미 있는 컨테이너는 다시 만들지 않고 켜기만 합니다. 다시 만들면 compose가 설정 파일(`infra/local/*.conf` 등)을
  // 이 명령을 돌린 폴더 기준으로 다시 걸어, 작업 폴더(worktree)에서 돌린 뒤 그 폴더를 지우면 컨테이너가 설정 파일을 잃습니다.
  runStep("의존 컨테이너 켜기(postgres·valkey·elasticmq)", "node", ["tools/local-compose.mjs", "up", "-d", "--wait", "--no-recreate", "postgres", "valkey", "elasticmq"], {
    cwd: repoRoot,
    logFile: setupLog,
  });
  if (!options.isSkipBuild) {
    runStep(
      "공통 패키지 빌드",
      "pnpm",
      ["turbo", "run", "build", "--filter=@ai-care/api^...", "--filter=@ai-care/worker^...", "--filter=@ai-care/device-simulator^..."],
      { cwd: repoRoot, logFile: setupLog },
    );
  }
  process.stdout.write(`[준비] 시험 DB ${TEST_DB_NAME} 새로 만들기… `);
  await recreateTestDatabase(local.DB_URL!);
  process.stdout.write("끝\n");
  runStep("마이그레이션", "pnpm", ["--filter", "@ai-care/api", "db:migrate"], { cwd: repoRoot, env, logFile: setupLog });
  runStep("시드", "pnpm", ["--filter", "@ai-care/api", "db:seed"], { cwd: repoRoot, env, logFile: setupLog });
  process.stdout.write("[준비] 시험 큐 만들기·비우기… ");
  await prepareQueues(env.SQS_ENDPOINT!);
  process.stdout.write("끝\n");

  const services: Service[] = [];
  const db = new pg.Pool({ connectionString: env.DB_URL, max: 4 });
  const stopAll = async () => {
    await Promise.all(services.map((s) => stopService(s)));
    await db.end();
  };
  const onSignal = () => {
    void stopAll().finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    services.push(startService("api", "@ai-care/api", { cwd: repoRoot, env, logDir }));
    services.push(startService("worker", "@ai-care/worker", { cwd: repoRoot, env, logDir }));
    process.stdout.write(`[준비] api(${TEST_API_PORT})·worker(${TEST_WORKER_PORT}) 기다리는 중… `);
    await waitHealthy(services[0]!, `http://localhost:${TEST_API_PORT}/health`, 90);
    await waitHealthy(services[1]!, `http://localhost:${TEST_WORKER_PORT}/health`, 90);
    process.stdout.write("끝\n");

    const ctx: ScenarioContext = { db, repoRoot, apiUrl: `http://localhost:${TEST_API_PORT}`, env, logDir, seed: await loadSeedTarget(db) };
    const results: Array<{ name: string; isPassed: boolean }> = [];
    for (const scenario of SCENARIOS.filter((s) => options.names.includes(s.name))) {
      console.log(`\n[각본] ${scenario.name}: ${scenario.title}`);
      const started = Date.now();
      let isPassed = false;
      try {
        const result = await scenario.run(ctx);
        isPassed = result.isPassed;
        result.checks.forEach((line) => console.log(`  ${line}`));
        if (!result.isPassed && result.incidentId) {
          console.log("  멈춘 단계(사건 이력):");
          (await describeIncident(db, result.incidentId)).forEach((line) => console.log(`    ${line}`));
        }
      } catch (error) {
        console.log(`  ❌ 각본을 돌리다 오류: ${error instanceof Error ? error.message : String(error)}`);
      }
      console.log(`  → ${isPassed ? "통과" : "실패"} (${((Date.now() - started) / 1000).toFixed(0)}초)`);
      results.push({ name: scenario.name, isPassed });
    }

    const failed = results.filter((r) => !r.isPassed);
    console.log(`\n[결과] ${results.length - failed.length}/${results.length} 통과${failed.length ? `, 실패: ${failed.map((r) => r.name).join(", ")}` : ""}`);
    if (failed.length > 0) {
      console.log(`  로그: ${logDir}/{api,worker,simulator-*}.log. 시험 DB ${TEST_DB_NAME}는 다음 실행 전까지 남아 있습니다`);
    }
    return failed.length === 0 ? 0 : 1;
  } finally {
    await stopAll();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`\n[중단] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
