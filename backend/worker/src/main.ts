import { createLogger, startHealthServer } from "@ai-care/shared";
import { readEnv } from "./env.js";

const env = readEnv();
const logger = createLogger({ service: "worker", level: env.LOG_LEVEL });

// 지금은 상태 확인 서버만 엽니다. SQS 워커 (알림 체인 타이머, 푸시 발송, 보고서 생성) 로직은 뒤 이슈가 이 자리에 더합니다.
const health = await startHealthServer({ service: "worker", port: env.WORKER_PORT, logger });

async function shutdown(signal: string): Promise<void> {
  logger.info("종료 신호를 받음", { signal });
  await health.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
