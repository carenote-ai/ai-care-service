import { createLogger, loadConfigForStartup } from "@ai-care/shared";
import { buildApp } from "./app.js";
import { createDatabase } from "./db/client.js";
import { readEnv } from "./env.js";

const env = readEnv();
const logger = createLogger({ service: "api", level: env.LOG_LEVEL });
// 설정 파일(config/detection.yaml)이 틀리면 어느 키인지 로그에 남기고 켜지지 않습니다. (#78)
loadConfigForStartup(logger); // 값은 뒤 이슈가 이 자리에서 받아 씁니다
const database = createDatabase(env.DB_URL);
const app = await buildApp({ logger, checkDatabase: () => database.ping() });

async function shutdown(signal: string): Promise<void> {
  logger.info("종료 신호를 받음", { signal });
  await app.close();
  await database.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ port: env.API_PORT, host: "0.0.0.0" });
logger.info("API 서버 시작", { port: env.API_PORT });
