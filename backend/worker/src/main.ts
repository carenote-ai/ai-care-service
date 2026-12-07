import { createLogger, loadConfigForStartup, startHealthServer } from "@ai-care/shared";
import { createPushSendHandler, createRecordingDispatcher } from "@ai-care/shared/notification";
import { createChainStepGuard, createHandlerRegistry, startOutboxRuntime, startQueueConsumer } from "@ai-care/shared/queue";
import { createIncidentUpdatedNotifier, createIoRedis, createMemoryRedisHub } from "@ai-care/shared/realtime";
import { readEnv } from "./env.js";

const env = readEnv();
const logger = createLogger({ service: "worker", level: env.LOG_LEVEL });
// 설정 파일(config/detection.yaml)이 틀리면 어느 키인지 로그에 남기고 켜지지 않습니다. (#78)
const config = loadConfigForStartup(logger);

// 못 보낸 아웃박스 메시지를 다시 보냅니다(outbox.poll_interval_sec마다). API·다른 프로그램도 각자 같은 일을 합니다. (#85)
const queue = startOutboxRuntime({ logger, config });

// 사건 갱신 알림(#101). REDIS_URL이 없으면 이 프로세스 안에서만 돕니다(API 서버에 닿지 않음).
if (!env.REDIS_URL) {
  logger.warn("REDIS_URL이 없어 실시간 알림이 이 프로세스 안에서만 돎", { key: "REDIS_URL" });
}
const redis = env.REDIS_URL ? createIoRedis(env.REDIS_URL, { logger }) : createMemoryRedisHub().client();

// 알림 발송기. 중간발표에서는 FCM 발송 함수(#98)가 없어 "기록 + 실시간 알림"으로 대신합니다(#150).
// #98이 생기면 이 한 줄을 FCM 발송기로 바꿉니다.
const dispatcher = createRecordingDispatcher({
  db: queue.db,
  notifyIncidentUpdated: createIncidentUpdatedNotifier({ redis, logger }),
  logger,
});

// 긴급 큐 처리: `PUSH_SEND`(1차·보호자 알림). 타이머·2차 전이(#103) 같은 다른 종류는 그 이슈가 처리기를 이 등록표에 더합니다.
const consumer = startQueueConsumer({
  queue: "EMERGENCY",
  db: queue.db,
  sqs: queue.sqs,
  logger,
  handler: createHandlerRegistry({
    PUSH_SEND: createPushSendHandler({ db: queue.db, dispatcher, logger, dispatchTimeoutSec: config.alert.fcm_timeout_sec }),
  }),
  // 체인 단계 발송은 보내기 전에 사건이 끝났는지 봅니다(F-NTF-01 11번).
  shouldProcess: createChainStepGuard(queue.db),
});

const health = await startHealthServer({ service: "worker", port: env.WORKER_PORT, logger });

async function shutdown(signal: string): Promise<void> {
  logger.info("종료 신호를 받음", { signal });
  await consumer.stop();
  await redis.close();
  await queue.close();
  await health.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
logger.info("긴급 워커 시작", { port: env.WORKER_PORT });
