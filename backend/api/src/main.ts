import {
  createLogger,
  createOpsAlerter,
  createOpsAlertTransportFromEnv,
  createPgDedupe,
  loadConfigForStartup,
  opsAlertPolicyFromConfig,
} from "@ai-care/shared";
import { startOutboxRuntime } from "@ai-care/shared/queue";
import { buildApp } from "./app.js";
import { parseWebOrigins, shouldMarkCookieSecure } from "./auth/index.js";
import { createDatabase } from "./db/client.js";
import { createDeviceTokenVerifier } from "./devices/device-token.js";
import { currentFallConfigResolver } from "./devices/fall-verification.js";
import { readEnv } from "./env.js";

const env = readEnv();
const logger = createLogger({ service: "api", level: env.LOG_LEVEL });
// 설정 파일(config/detection.yaml)이 틀리면 어느 키인지 로그에 남기고 켜지지 않습니다. (#78)
const config = loadConfigForStartup(logger);
const database = createDatabase(env.DB_URL);
// 못 보낸 아웃박스 메시지를 다시 보냅니다(outbox.poll_interval_sec마다). 긴급 워커·DLQ 처리기도 각자 같은 일을 합니다. (#85)
const queue = startOutboxRuntime({ logger, config });
const opsAlertPolicy = opsAlertPolicyFromConfig(config);
const sendOpsAlert = createOpsAlerter({
  transport: createOpsAlertTransportFromEnv(process.env, { logger, policy: opsAlertPolicy }),
  dedupe: createPgDedupe(database.db.$client),
  logger,
  policy: opsAlertPolicy,
});
if (!env.AUTH_JWT_SECRET) {
  logger.warn("토큰 서명 키가 없어 기기 토큰을 모두 거절합니다", { key: "AUTH_JWT_SECRET" });
}
const webOrigins = parseWebOrigins(env.WEB_ORIGINS);
if (!env.AUTH_JWT_SECRET) {
  logger.warn("토큰 서명 키가 없어 로그인 API를 열지 않습니다", { key: "AUTH_JWT_SECRET" });
}
const app = await buildApp({
  logger,
  checkDatabase: () => database.ping(),
  // 로그인·토큰·내 정보(#82). 서명 키가 없으면 열지 않습니다.
  auth: env.AUTH_JWT_SECRET
    ? { db: database.db, config, jwtSecret: env.AUTH_JWT_SECRET, webOrigins, secureCookie: shouldMarkCookieSecure(webOrigins), logger }
    : undefined,
  // 감지 이벤트 수신(#100). 설정 버전은 #95 전까지 지금 설정만 씁니다.
  deviceEvents: {
    db: database.db,
    outbox: queue.outbox,
    config,
    resolveFallConfig: currentFallConfigResolver(config),
    verifyDeviceToken: createDeviceTokenVerifier(env.AUTH_JWT_SECRET),
    sendOpsAlert,
    logger,
  },
});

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
