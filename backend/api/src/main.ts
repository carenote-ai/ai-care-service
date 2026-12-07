import { createLogger } from "@ai-care/shared";
import { buildApp } from "./app.js";
import { createDatabase } from "./db/client.js";
import { readEnv } from "./env.js";

const env = readEnv();
const logger = createLogger({ service: "api", level: env.LOG_LEVEL });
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
