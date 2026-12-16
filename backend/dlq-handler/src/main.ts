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
import { createCallCapGate, createDlqPhaseRegistry, startDlqConsumer, type DlqConsumer } from "@ai-care/shared/escalation";
import { createSqsClient, createSqsGateway, readSqsEnv } from "@ai-care/shared/queue";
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
const emergencyCall = createEmergencyCallFromEnv({ service: "dlq-handler", config, logger, db: queue.db, sendOpsAlert, gate });
emergencyEscalation.set(emergencyCall);

// 긴급 DLQ 처리(#106, F-ESC-04 DLQ 처리 표). 1차 발송 실패는 2차로, 2차 발송 실패는 119 접수 공통 함수로 넘기고, 타이머는 처리 함수를 1번 실행하며(#522), 처리마다 운영 알림을 한 번 보냅니다.
// DLQ 주소(`SQS_EMERGENCY_DLQ_URL`)는 받기·지우기에만 쓰고, 보내는 곳은 긴급 큐뿐입니다(인프라 구성 3.17).
// 주소가 없으면 상태 확인 서버와 아웃박스 재발송만 켜고 DLQ는 읽지 않습니다(로그로 알림).
let dlqConsumer: DlqConsumer | null = null;
let dlqClient: { destroy(): void } | null = null;
if (process.env.SQS_EMERGENCY_DLQ_URL) {
  const dlqEnv = readSqsEnv(process.env, ["EMERGENCY", "EMERGENCY_DLQ"]);
  const client = createSqsClient(dlqEnv);
  dlqClient = client;
  const dlqSqs = createSqsGateway({ client, urls: dlqEnv.urls, publishTimeoutSec: config.outbox.publish_timeout_sec });
  dlqConsumer = startDlqConsumer({
    db: queue.db,
    outbox: queue.outbox,
    sqs: dlqSqs,
    alert: config.alert,
    logger,
    sendOpsAlert,
    // 접수 함수가 사건을 바꾼 트랜잭션 안에서 DLQ 처리 결과와 처리 키를 남기도록 콜백을 요청에 넣어 넘깁니다(#522).
    report119: emergencyCall ? (outbox, request, hooks) => emergencyCall.report(outbox, { ...request, ...hooks }) : null,
    // DLQ에 온 타이머는 긴급 큐에 다시 넣지 않고 같은 타이머 처리 함수를 여기서 1번 실행합니다(#522, F-ESC-04 `[팀장 결정 12/1]`).
    // DLQ 처리기는 Redis가 없어 확인·조치 만료(READ·ACTION)만 실행하고, 그 밖의 다음 동작은 운영에 알린 뒤 주기 점검에 맡깁니다(`createDlqPhaseRegistry`).
    registry: createDlqPhaseRegistry({ alert: config.alert, logger, sendOpsAlert }),
  });
} else {
  logger.error("SQS_EMERGENCY_DLQ_URL이 없어 긴급 DLQ를 읽지 않음");
}

const health = await startHealthServer({ service: "dlq-handler", port: env.DLQ_HANDLER_PORT, logger });

async function shutdown(signal: string): Promise<void> {
  logger.info("종료 신호를 받음", { signal });
  await dlqConsumer?.stop();
  dlqClient?.destroy();
  await queue.close();
  await health.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
