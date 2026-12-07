import { createLogger, loadConfigForStartup, startHealthServer } from "@ai-care/shared";
import { readEnv } from "./env.js";

const env = readEnv();
const logger = createLogger({ service: "dlq-handler", level: env.LOG_LEVEL });
// 설정 파일(config/detection.yaml)이 틀리면 어느 키인지 로그에 남기고 켜지지 않습니다. (#78)
loadConfigForStartup(logger); // 값은 뒤 이슈가 이 자리에서 받아 씁니다

// 지금은 상태 확인 서버만 엽니다. DLQ 처리기 (2차 전이·119 모의 전환, Discord 알림) 로직은 뒤 이슈가 이 자리에 더합니다.
const health = await startHealthServer({ service: "dlq-handler", port: env.DLQ_HANDLER_PORT, logger });

async function shutdown(signal: string): Promise<void> {
  logger.info("종료 신호를 받음", { signal });
  await health.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
