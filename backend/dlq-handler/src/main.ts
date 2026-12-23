import {
  createLogger,
  createOpsAlerter,
  createOpsAlertTransportFromEnv,
  createPgDedupe,
  loadConfigForStartup,
  isWithinStartupGrace,
  opsAlertPolicyFromConfig,
  startHealthServer,
} from "@ai-care/shared";
import { createEmergencyCallFromEnv, createLazyEmergencyEscalation, emergencyCallPolicyFromConfig, listUnacceptedEmergencyCalls } from "@ai-care/shared/emergency-call";
import {
  createCallCapGate,
  createCloseCheckWatch,
  createDlqPhaseRegistry,
  createDlqSweepEscalation,
  createEmergencyCallAdapters,
  createEmergencyPhaseRegistry,
  createIncidentModeStarter,
  createRecheckRequester,
  createRecoveryWatch,
  createRecordingDevicePush,
  startDlqConsumer,
  startEscalationSweep,
  startUnobservedDetector,
  withRecoveryCheck,
  type DlqConsumer,
} from "@ai-care/shared/escalation";
import { createSqsClient, createSqsGateway, readSqsEnv } from "@ai-care/shared/queue";
import { createDbModeConditions, createIncidentUpdatedNotifier, createIoRedis, createMemoryRedisHub, stopIncidentModeIfDone } from "@ai-care/shared/realtime";
import { canRunSweep, readEnv } from "./env.js";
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
// 사건 갱신 알림(#101)과 재확인 요청(#105)이 쓰는 Redis. 주기 점검(#107)이 사건을 넘기면 화면에 알리고, 재확인 요청을 감지 기기가 붙은 API 서버로 보냅니다.
// REDIS_URL이 없으면 이 프로세스 안에서만 돌아 화면 갱신과 재확인 요청이 API 서버에 닿지 않습니다(재확인은 응답이 없는 것으로 판정).
if (!env.REDIS_URL) {
  logger.warn("REDIS_URL이 없어 실시간 알림이 이 프로세스 안에서만 돎(주기 점검은 켜지 않음)", { key: "REDIS_URL" });
}
const redis = env.REDIS_URL ? createIoRedis(env.REDIS_URL, { logger }) : createMemoryRedisHub().client();
const notifyIncidentUpdated = createIncidentUpdatedNotifier({ redis, logger });

// 1단계(상한 확인)는 #105의 게이트입니다. 점수 불일치 사건의 2차 발송 실패도 바로 119로 넘기지 않고 119 보류를 거칩니다(F-ESC-04 표).
const gate = createCallCapGate({ alert: config.alert, logger, sendOpsAlert, notifyIncidentUpdated });
// 119 접수 기록 암호화는 `FIELD_ENCRYPTION_KMS_KEY_ID`가 있으면 KMS, 없으면 로컬 키(`FIELD_ENCRYPTION_LOCAL_KEY`)로 api와 같은 공통 함수가 고릅니다(#358).
const emergencyCall = createEmergencyCallFromEnv({ service: "dlq-handler", config, logger, db: queue.db, sendOpsAlert, notifyIncidentUpdated, gate });
emergencyEscalation.set(emergencyCall);
const report119 = emergencyCall ? emergencyCall.report.bind(emergencyCall) : null;

// 주기 점검(#107 할 일 5·6). 긴급 워커와 같은 등록표로, 켜질 때 바로 한 번, 그 뒤 `alert.sweep_interval_sec`마다 마감이 지난 사건의 처리 함수를 직접 실행합니다.
// 긴급 워커가 모두 멈춰도 사건이 마감 시각대로 이어집니다. 여러 곳이 같은 사건을 잡아도 사건 행 잠금과 조건부 업데이트로 한 곳만 진행합니다.
// 재확인에서 위험 지속이면 1·2차 단계 알림이 하나도 발송되지 않았을 때 접수 사유를 "발송 실패"(`PUSH_FAILED`)로 남기고 운영에 한 번 알립니다(G-60).
const recoveryWatch = createRecoveryWatch(redis);
const { retryAcceptance, reportUnobserved, reportDispatch119, reportHelp119 } = createEmergencyCallAdapters({ emergencyCall, outbox: queue.outbox, logger });
const phaseRegistry = createEmergencyPhaseRegistry({
  config,
  logger,
  sendOpsAlert,
  requester: createRecheckRequester({ db: queue.db, redis, push: createRecordingDevicePush(logger), config, logger }),
  escalateTo119: createDlqSweepEscalation({ db: queue.db, outbox: queue.outbox, report119, sendOpsAlert, logger }),
  retryAcceptance,
  reportUnobserved,
  // 단계를 넘기기 전에 회복을 다시 봅니다(#109, F-ESC-05 2번).
  recoveryWatch,
  // 닫은 뒤 확인(#135)의 자세 판정과 출동 확인 끝의 119·사건 모드 다시 켜기.
  closeCheckWatch: createCloseCheckWatch(redis),
  reportDispatch119,
  reportHelp119,
  startIncidentMode: createIncidentModeStarter({ db: queue.db, redis, logger }),
  // 확인이 끝나 유지 조건이 사라지면 커밋 뒤 사건 모드를 끕니다(F-INC-07 1번).
  stopIncidentModeIfDone: (input) => stopIncidentModeIfDone({ db: queue.db, redis, conditions: createDbModeConditions(queue.db) }, input),
});
const emergencyCallPolicy = emergencyCallPolicyFromConfig(config);
// REDIS_URL이 없으면 점검을 켜지 않습니다: 재확인 좌표를 읽지 못해 "판정 불가"가 되고, 긴급 워커와 같은 사건을 먼저 잡으면 정상일 때도 119가 늦어집니다. 인프라가 REDIS_URL을 넣은 뒤 켜집니다.
if (!canRunSweep(env)) {
  logger.error("REDIS_URL이 없어 DLQ 처리기의 주기 점검을 켜지 않음", { key: "REDIS_URL" });
}
const sweeper = !canRunSweep(env) ? null : startEscalationSweep({
  db: queue.db,
  alert: config.alert,
  outbox: queue.outbox,
  registry: phaseRegistry,
  sendOpsAlert,
  logger,
  notifyIncidentUpdated,
  listUnaccepted: () => listUnacceptedEmergencyCalls(queue.db, emergencyCallPolicy),
  retryAcceptance,
  intervalSec: config.alert.sweep_interval_sec,
});

// "상태를 볼 수 없음"(F-ESC-10, #1152). 긴급 워커가 모두 멈추고 좌표도 없으면 재확인이 "판정 불가"로 되풀이되므로, 긴급 워커와 같은 감시를 여기서도 켭니다.
// 여러 곳이 동시에 돌아도 사건 행 잠금과 조건부 업데이트로 한 곳만 바꿉니다. 마감(`UNOBSERVED`)은 위 주기 점검이 119 접수로 넘깁니다.
// REDIS_URL이 없으면 켜지 않습니다: 좌표를 볼 수 없어 진행 중인 모든 낙상을 "상태를 볼 수 없음"으로 바꿉니다.
if (!canRunSweep(env)) {
  logger.error("REDIS_URL이 없어 DLQ 처리기의 상태를 볼 수 없음 감시를 켜지 않음", { key: "REDIS_URL" });
}
const unobservedDetector = !canRunSweep(env)
  ? null
  : startUnobservedDetector({
      db: queue.db,
      outbox: queue.outbox,
      redis,
      alert: config.alert,
      logger,
      isWithinGrace: () => isWithinStartupGrace(config.device.offline_threshold_sec),
      notifyIncidentUpdated,
    });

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
    // DLQ에 온 타이머는 확인·조치 만료(READ·ACTION)만 실행하고, 그 밖의 다음 동작은 운영에 알린 뒤 위의 주기 점검에 맡깁니다(`createDlqPhaseRegistry`).
    // 주기 점검과 같이 단계를 넘기기 전에 회복을 다시 봅니다(#109, F-ESC-05 2번).
    registry: withRecoveryCheck(createDlqPhaseRegistry({ alert: config.alert, logger, sendOpsAlert }), { watch: recoveryWatch, alert: config.alert, logger }),
  });
} else {
  logger.error("SQS_EMERGENCY_DLQ_URL이 없어 긴급 DLQ를 읽지 않음");
}

const health = await startHealthServer({ service: "dlq-handler", port: env.DLQ_HANDLER_PORT, logger });

async function shutdown(signal: string): Promise<void> {
  logger.info("종료 신호를 받음", { signal });
  await dlqConsumer?.stop();
  await unobservedDetector?.stop();
  await sweeper?.stop();
  dlqClient?.destroy();
  await queue.close();
  await redis.close();
  await health.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
