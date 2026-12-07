import { createLogger, loadConfigForStartup } from "@ai-care/shared";
import { startOutboxRuntime } from "@ai-care/shared/queue";
import { buildApp } from "./app.js";
import { createDatabase } from "./db/client.js";
import { readEnv } from "./env.js";

const env = readEnv();
const logger = createLogger({ service: "api", level: env.LOG_LEVEL });
// 설정 파일(config/detection.yaml)이 틀리면 어느 키인지 로그에 남기고 켜지지 않습니다. (#78)
loadConfigForStartup(logger); // 값은 뒤 이슈가 이 자리에서 받아 씁니다
const database = createDatabase(env.DB_URL);
// 못 보낸 아웃박스 메시지를 다시 보냅니다(outbox.poll_interval_sec마다). 긴급 워커·DLQ 처리기도 각자 같은 일을 합니다. (#85)
const queue = startOutboxRuntime({ logger });
const app = await buildApp({ logger, checkDatabase: () => database.ping() });

async function shutdown(signal: string): Promise<void> {
  logger.info("종료 신호를 받음", { signal });
  await app.close();
  await queue.close();
  await database.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ port: env.API_PORT, host: "0.0.0.0" });
logger.info("API 서버 시작", { port: env.API_PORT });
