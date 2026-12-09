import {
  createLogger,
  createOpsAlerter,
  createOpsAlertTransportFromEnv,
  createPgDedupe,
  loadConfigForStartup,
  opsAlertPolicyFromConfig,
  startHealthServer,
} from "@ai-care/shared";
import { createEmergencyCallFromEnv, createLazyEmergencyEscalation } from "@ai-care/shared/emergency-call";
import { createCallCapGate } from "@ai-care/shared/escalation";
import { readEnv } from "./env.js";
import { startDlqHandlerOutbox } from "./outbox-runtime.js";

const env = readEnv();
const logger = createLogger({ service: "dlq-handler", level: env.LOG_LEVEL });
// 설정 파일(config/detection.yaml)이 틀리면 어느 키인지 로그에 남기고 켜지지 않습니다. (#78)
const config = loadConfigForStartup(logger);

// 못 보낸 아웃박스 메시지를 다시 보냅니다(outbox.poll_interval_sec마다). API·다른 프로그램도 각자 같은 일을 합니다. (#85)
// DLQ 처리기는 긴급 큐에만 보낼 수 있어(인프라 구성 3.17) 긴급 큐 주소(`SQS_EMERGENCY_QUEUE_URL`)만 읽고 긴급 큐 행만 보냅니다.
// 보고서 큐 주소는 없어도 켜지고, 보고서 큐 행은 API의 재발송이 보냅니다(#395).
// 타이머 메시지를 정한 횟수만큼 큐에 넣지 못하면 다음 단계로 넘깁니다(#103 할 일 5).
// 2단계 예약 실패는 119 접수 공통 함수로 넘깁니다(#104). 그 함수는 아웃박스·DB가 생긴 뒤에 켜므로 자리만 먼저 꽂아 둡니다.
const emergencyEscalation = createLazyEmergencyEscalation(logger);
const queue = startDlqHandlerOutbox({ logger, config, escalateTo119: emergencyEscalation.escalateTo119 });

// 운영 알림(#80)과 119 접수 공통 함수(#104). DLQ 처리기의 119 전환(#106)이 같은 함수를 씁니다.
const opsAlertPolicy = opsAlertPolicyFromConfig(config);
const sendOpsAlert = createOpsAlerter({
  transport: createOpsAlertTransportFromEnv(process.env, { logger, policy: opsAlertPolicy }),
  dedupe: createPgDedupe(queue.pool),
  logger,
  policy: opsAlertPolicy,
});
// 1단계(상한 확인)는 #105의 게이트입니다. 점수 불일치 사건의 2차 발송 실패도 바로 119로 넘기지 않고 119 보류를 거칩니다(F-ESC-04 표).
const gate = createCallCapGate({ alert: config.alert, logger, sendOpsAlert });
// 119 접수 기록 암호화는 `FIELD_ENCRYPTION_KMS_KEY_ID`가 있으면 KMS, 없으면 로컬 키(`FIELD_ENCRYPTION_LOCAL_KEY`)로 api와 같은 공통 함수가 고릅니다(#358).
emergencyEscalation.set(createEmergencyCallFromEnv({ service: "dlq-handler", config, logger, db: queue.db, sendOpsAlert, gate }));

// 상태 확인 서버 말고 SQS 처리 로직은 아직 없습니다. DLQ 처리기 (2차 전이·119 모의 전환, Discord 알림) 로직은 뒤 이슈가 이 자리에 더합니다.
const health = await startHealthServer({ service: "dlq-handler", port: env.DLQ_HANDLER_PORT, logger });

async function shutdown(signal: string): Promise<void> {
  logger.info("종료 신호를 받음", { signal });
  await queue.close();
  await health.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
