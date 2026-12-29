import {
  createLogger,
  startTracing,
  createOpsAlerter,
  createOpsAlertTransportFromEnv,
  createPgDedupe,
  type SendOpsAlert,
  isWithinStartupGrace,
  loadConfigForStartup,
  metricsRegistry,
  opsAlertPolicyFromConfig,
  reportJobsPending,
  startHealthServer,
} from "@ai-care/shared";
import {
  createCallCapGate,
  createCloseCheckWatch,
  createEmergencyCallAdapters,
  createEmergencyPhaseRegistry,
  createEscalationTimerGuard,
  createEscalationTimerHandler,
  createIncidentModeStarter,
  createIncidentClosedHandler,
  createRecheckRequester,
  createRecoveryWatch,
  createRecordingDevicePush,
  createTimerScheduleFailureHook,
  startEscalationSweep,
  startUnobservedDetector,
} from "@ai-care/shared/escalation";
import { recipientPhonesFromDb } from "@ai-care/shared/recipients";
import { startOfflineDetector, startServerAliveTicker } from "@ai-care/shared/devices";
import { createEmergencyCallFromEnv, createLazyEmergencyEscalation, emergencyCallPolicyFromConfig, listUnacceptedEmergencyCalls } from "@ai-care/shared/emergency-call";
import {
  createCombinedDispatcher,
  createFcmDevicePush,
  startPushFailureMonitor,
  createDbFcmTokenStore,
  createFcmDispatcher,
  createVerifiedGoogleFcmClient,
  createPushSendHandler,
  pushRetryVisibilitySec,
  createRecordingDispatcher,
} from "@ai-care/shared/notification";
import { createChainStepGuard, createHandlerRegistry, startOutboxRuntime, startQueueConsumer, type QueueConsumer } from "@ai-care/shared/queue";
import {
  createCloseLiveView,
  createDbModeConditions,
  createIncidentUpdatedNotifier,
  createIoRedis,
  createLinkExpireHandler,
  createLiveKitRoomService,
  createLiveRoomCloseHandler,
  createMemoryRedisHub,
  liveKitConfigFromEnv,
  stopIncidentModeIfDone,
} from "@ai-care/shared/realtime";
import { readEnv, resolvePushProvider, warnIfAckTokenSecretMissing } from "./env.js";
import { createPdfRenderer, createReportMailSender } from "./report-delivery-adapters.js";
import { createIndexDepsForWorker, createLlmForWorker, startReportConsumerFromEnv, startScheduledJobs } from "./report-queue.js";
import { resolveWorkerPlan } from "./worker-queues.js";

const env = readEnv();
const logger = createLogger({ service: "worker", level: env.LOG_LEVEL });
// OpenTelemetry(F-OPS-03, #168): `OTEL_EXPORTER_OTLP_ENDPOINT`가 있을 때만 켭니다. 수집기 주소는 인프라가 정합니다.
const tracing = startTracing("worker");

// 워커 종류(`WORKER_QUEUES`). 같은 이미지로 긴급 워커(`emergency`)와 정기 워커(`report`)를 따로 띄웁니다.
// 값이 없으면 지금 동작(긴급 큐 + `S3_BUCKET`이 있으면 보고서 큐)이고, 모르는 값이면 키 이름과 허용값만 남기고 켜지 않습니다.
const planResult = resolveWorkerPlan(process.env);
if (!planResult.ok) {
  logger.error("워커 종류 값을 알 수 없어 켜지 않음", { key: planResult.key, allowed: planResult.allowed.join(", ") });
  process.exit(1);
}
const plan = planResult.plan;

// 설정 파일(config/detection.yaml)이 틀리면 어느 키인지 로그에 남기고 켜지지 않습니다. (#78)
const config = loadConfigForStartup(logger);

// 못 보낸 아웃박스 메시지를 다시 보냅니다(outbox.poll_interval_sec마다). API·다른 프로그램도 각자 같은 일을 합니다. (#85)
// 이 워커가 보낼 권한이 있는 큐(`plan.publishQueues`)의 행만 보내고, 나머지는 API의 재발송에 맡깁니다.
// 타이머 메시지를 정한 횟수만큼 큐에 넣지 못하면 다음 단계로 넘깁니다(#103 할 일 5). 긴급 큐를 다루는 워커만 넘깁니다.
// 2단계 예약 실패는 119 접수 공통 함수로 넘깁니다(#104). 그 함수는 아웃박스·DB가 생긴 뒤에 켜므로 자리만 먼저 꽂아 둡니다.
const emergencyEscalation = createLazyEmergencyEscalation(logger);
const queue = startOutboxRuntime({
  logger,
  config,
  queues: plan.queues,
  publishQueues: plan.publishQueues,
  ...(plan.emergency
    ? { onPublishExhausted: createTimerScheduleFailureHook({ config, logger, escalateTo119: emergencyEscalation.escalateTo119 }) }
    : {}),
});

// 알림 발송기. 긴급 큐(체인·보호자)와 보고서 큐(일반 채널)가 같이 씁니다(#98).
const push = plan.emergency || plan.report !== "off" ? await createPushParts() : null;

// 긴급 쪽 일(체인 타이머·재확인, FCM 발송, 119 접수, 기기 끊김 점검)은 긴급 큐를 다루는 워커에서만 켭니다. 동작은 바꾸지 않고 켤지만 나눕니다.
const emergencyPart = plan.emergency ? await startEmergencyPart() : null;

// 보고서 큐 처리(#152): 문서 추출·일일 보고서 생성(처리기는 report-queue.ts). 긴급 큐 소비자와 따로 돌며 긴급 큐 처리 경로는 바꾸지 않습니다.
// S3 버킷(`S3_BUCKET`)이 없으면 켜지 않습니다. LLM(`LLM_PROVIDER`)이 꺼져 있으면 문서 추출은 `FAILED`와 원문 텍스트로 끝납니다.
let reportConsumer: QueueConsumer | null = null;
let reportOpsAlert: SendOpsAlert | null = null;
if (plan.report !== "off") {
  // 보고서 큐의 운영 알림: 보고서 전달(#143)과 LLM 모델 별칭 대체(#417)가 같이 씁니다. 횟수는 발송 재시도 키를 같이 씁니다(전용 키 없음).
  const reportAlertPolicy = opsAlertPolicyFromConfig(config);
  reportOpsAlert = createOpsAlerter({
    transport: createOpsAlertTransportFromEnv(process.env, { logger, policy: reportAlertPolicy }),
    dedupe: createPgDedupe(queue.pool),
    logger,
    policy: reportAlertPolicy,
  });
  // 관리자가 작업마다 고른 모델 별칭(F-ADM-04, #417)을 작업마다 DB에서 읽어 요청에 싣습니다.
  const reportLlm = createLlmForWorker(process.env, config, { db: queue.db, sendOpsAlert: reportOpsAlert, logger });
  if (!reportLlm) {
    logger.warn("LLM이 꺼져 있어 문서 추출은 FAILED와 원문 텍스트로 끝남", { key: "LLM_PROVIDER" });
  }
  // 값이 없을 때(지금 동작)는 켜지 못해도(빈 값·잘못된 값) 긴급 큐 소비자는 위에서 이미 돌고 있고, 여기서는 경고만 남깁니다.
  const delivery = {
    mailer: createReportMailSender(process.env, logger),
    pdf: createPdfRenderer(process.env),
    maxAttempts: config.alert.send_retry_count,
    mailQuota: { dailyLimit: config.report.mail_daily_limit, incidentReserve: config.report.mail_incident_reserve },
    sendOpsAlert: reportOpsAlert,
  };
  reportConsumer = startReportConsumerFromEnv(process.env, { runtime: queue, llm: reportLlm, generateRetryCount: config.report.generate_retry_count, hiddenTextRule: { maxFontPt: config.upload.pdf_hidden_font_max_pt, colorMin: config.upload.pdf_hidden_color_min }, uptime: { lowUptimePct: config.report.low_uptime_pct, serverDownGapSec: config.report.server_down_gap_sec }, baseline: { days: config.lying.baseline_days, ratio: config.lying.baseline_ratio }, fall: config.fall, delivery, index: createIndexDepsForWorker(process.env, config), push: { dispatcher: push!.dispatcher, alert: config.alert, ackTokenSecret: env.AUTH_JWT_SECRET }, logger });
  if (!reportConsumer && plan.report === "required") {
    // 정기 워커가 할 일 없이 떠 있으면 보고서가 조용히 안 만들어지므로 켜지 않습니다. 이유(버킷 없음·S3 설정 틀림)를 나눠 남깁니다. 값은 남기지 않습니다.
    const hasBucket = Boolean(process.env.S3_BUCKET?.trim());
    logger.error("정기 워커인데 보고서 큐 소비자를 켜지 못해 워커를 켜지 않음", {
      key: hasBucket ? "S3_*" : "S3_BUCKET",
      reason: hasBucket ? "S3 설정이 틀림(바로 앞 경고에 키 이름)" : "S3_BUCKET이 없음",
    });
    await queue.close();
    process.exit(1);
  }
}

// 하루 한 번 도는 정기 작업(#153: 일일 리포트 등록·로그인 만료 알림·보존 기간 삭제, 내용은 report-queue.ts). 보고서 큐 소비자가 켜진 워커에서만 돌립니다.
// 서버 생존 신호(#766). API와 따로 남기며, 어느 프로세스든 신호가 있으면 서버가 살아 있던 것으로 봅니다.
const serverAlive = startServerAliveTicker({ db: queue.db, processId: "worker", intervalSec: config.report.server_alive_interval_sec, logger });
const scheduledJobs = reportConsumer && reportOpsAlert ? startScheduledJobs({ runtime: queue, config, logger, env: process.env, sendOpsAlert: reportOpsAlert }) : null;

// 지표(F-OPS-02, #168): 보고서 큐를 읽는 워커만 대기 중인 보고서 작업 수를 냅니다. `/metrics`를 읽을 때 SQS에 묻습니다.
const readReportDepth = queue.sqs.approximateDepth?.bind(queue.sqs);
if (reportConsumer && readReportDepth) {
  metricsRegistry.setCollector("report_queue", async () => reportJobsPending.set(undefined, await readReportDepth("REPORT")));
}

const health = await startHealthServer({ service: "worker", port: env.WORKER_PORT, logger });

async function shutdown(signal: string): Promise<void> {
  logger.info("종료 신호를 받음", { signal });
  await emergencyPart?.stop();
  await scheduledJobs?.stop();
  await serverAlive.stop();
  await reportConsumer?.stop();
  await push?.redis.close();
  await queue.close();
  await health.close();
  await tracing.shutdown();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
logger.info(plan.emergency ? "긴급 워커 시작" : "정기 워커 시작", {
  port: env.WORKER_PORT,
  workerQueues: plan.mode ?? "unset",
  emergency: plan.emergency,
  report: reportConsumer !== null,
});

/** 긴급·보고서 큐가 함께 쓰는 발송기와 실시간 알림. */
async function createPushParts() {
  // 사건 갱신 알림(#101). REDIS_URL이 없으면 이 프로세스 안에서만 돕니다(API 서버에 닿지 않음).
  if (!env.REDIS_URL) {
    logger.warn("REDIS_URL이 없어 실시간 알림이 이 프로세스 안에서만 돎", { key: "REDIS_URL" });
  }
  // 푸시의 `ackToken` 서명 키(#126). 없으면 토큰 없이 보내므로 시작할 때 알립니다(#304).
  warnIfAckTokenSecretMissing(env, logger);
  const redis = env.REDIS_URL ? createIoRedis(env.REDIS_URL, { logger }) : createMemoryRedisHub().client();

  // 알림 발송기. 기본은 "기록 + 실시간 알림"(#150)이고, `PUSH_PROVIDER=fcm`(키 파일 있음)이면 실시간 알림을 먼저 낸 뒤 FCM으로도 보냅니다(#98 중간발표).
  // 키가 없으면 키 이름만 경고하고 기록 발송기로 동작합니다.
  const notifyIncidentUpdated = createIncidentUpdatedNotifier({ redis, logger });
  const recordingDispatcher = createRecordingDispatcher({ db: queue.db, notifyIncidentUpdated, logger });
  // 키는 시작할 때 한 번 실제로 써 봅니다. 깨졌거나 폐기된 키면 그때 경고하고 기록 발송기로 동작합니다.
  const fcmClient = resolvePushProvider(env, logger) === "fcm" ? await createVerifiedGoogleFcmClient({ logger }) : null;
  const dispatcher = fcmClient
    ? createCombinedDispatcher(
        recordingDispatcher,
        createFcmDispatcher({
          tokens: createDbFcmTokenStore(queue.db),
          client: fcmClient,
          config: { fcmTimeoutSec: config.alert.fcm_timeout_sec, pushTtlSec: config.alert.push_ttl_sec },
          logger,
        }),
      )
    : recordingDispatcher;

  return { redis, notifyIncidentUpdated, dispatcher, fcmClient };
}

/** 긴급 쪽 일을 켭니다. 안의 내용은 `WORKER_QUEUES` 전과 같고, 함수로 묶기만 했습니다. */
async function startEmergencyPart(): Promise<{ stop(): Promise<void> }> {
  // 운영 알림(#80). 처리기가 없는 다음 동작을 알립니다(#103 할 일 7).
  const opsAlertPolicy = opsAlertPolicyFromConfig(config);
  const sendOpsAlert = createOpsAlerter({
    transport: createOpsAlertTransportFromEnv(process.env, { logger, policy: opsAlertPolicy }),
    dedupe: createPgDedupe(queue.pool),
    logger,
    policy: opsAlertPolicy,
  });

  const { redis, notifyIncidentUpdated, dispatcher, fcmClient } = push!;

  // 119 접수 공통 함수(#104). 웹훅(`MOCK_119_PROVIDER`, `DISCORD_119_WEBHOOK_URL`)이 없으면 가짜 구현(콘솔 로그)입니다. 암호화 키·`ADMIN_WEB_BASE_URL`이 없으면 켜지 않습니다.
  // 1단계(상한 확인)는 #105의 게이트(하루 상한·점수 불일치 → 119 보류, 시스템 전체 상한 → 미룸)입니다. `CALL_RETRY` 처리기(#107)와 DLQ의 119 전환(#106)이 같은 함수를 씁니다.
  const gate = createCallCapGate({ alert: config.alert, logger, sendOpsAlert, notifyIncidentUpdated });
  const emergencyCall = createEmergencyCallFromEnv({ service: "worker", config, logger, db: queue.db, sendOpsAlert, notifyIncidentUpdated, gate });
  emergencyEscalation.set(emergencyCall);
  // 접수만 다시 시도(#107 `CALL_RETRY`, #292)와 "상태를 볼 수 없음" 마감의 119(#129). DLQ 처리기와 같은 함수입니다.
  const { retryAcceptance, reportUnobserved, reportDispatch119, reportHelp119 } = createEmergencyCallAdapters({ emergencyCall, outbox: queue.outbox, logger });

  // 재확인 요청(#105): 감지 기기에 `RECHECK_REQUEST`(서버 사이 전달 채널 → 기기가 붙은 API 서버), 끊긴 기기에는 FCM `CHECK_STATE`.
  // 감지 폰 `CHECK_STATE`(#98). FCM이 꺼져 있으면 기록만 남깁니다.
  const devicePush = fcmClient ? createFcmDevicePush({ client: fcmClient, fcmTimeoutSec: config.alert.fcm_timeout_sec }) : createRecordingDevicePush(logger);
  const recheckRequester = createRecheckRequester({ db: queue.db, redis, push: devicePush, config, logger });

  // 사건 모드 유지 조건: 체인 진행과 실시간 열람 시간(#182). API의 상태 확인과 같은 판정입니다.
  const modeConditions = createDbModeConditions(queue.db);

  // 단계별 처리기 등록표(#103). DLQ 처리기의 주기 점검(#107 할 일 5)과 같은 함수로 만듭니다(늦어진 사건 규칙 `withResumeRules` 포함).
  // 재확인에서 위험 지속이면 커밋한 뒤 119 접수 공통 함수(사유 `NO_RESPONSE`)를 부릅니다.
  // 119 보류 중 담당자 전원에게 알림이 닿지 않아 조건 미달이어도 넘기는 사건(부록 B 307번, #556)과
  // 보류를 거치지 않은 사건에서 앞선 "[위험 지속]" 알림이 모두 실패한 사건(부록 B 316번, #594)은 사유 `PUSH_FAILED`입니다.
  const phaseRegistry = createEmergencyPhaseRegistry({
    config,
    logger,
    sendOpsAlert,
    requester: recheckRequester,
    escalateTo119: async (incident, trigger) => {
      if (trigger === "NO_RESPONSE") {
        await emergencyEscalation.escalateTo119(queue.outbox, incident);
        return;
      }
      if (!emergencyCall) {
        logger.error("알림이 닿지 않아 조건 미달이어도 119에 넘길 사건이지만 119 접수 함수가 켜져 있지 않아 마감 시각과 주기 점검에 맡김", { incidentId: incident.id });
        return;
      }
      await emergencyCall.report(queue.outbox, { incidentId: incident.id, trigger });
    },
    retryAcceptance,
    reportUnobserved,
    // 단계를 넘기기 전에 회복을 다시 봅니다(#109, F-ESC-05 2번).
    recoveryWatch: createRecoveryWatch(redis),
    // 닫은 뒤 확인(#135)의 자세 판정과 출동 확인 끝의 119·사건 모드 다시 켜기.
    closeCheckWatch: createCloseCheckWatch(redis),
    reportDispatch119,
    reportHelp119,
    startIncidentMode: createIncidentModeStarter({ db: queue.db, redis, logger }),
    // 확인이 끝나 유지 조건이 사라지면 커밋 뒤 사건 모드를 끕니다(F-INC-07 1번).
    stopIncidentModeIfDone: (input) => stopIncidentModeIfDone({ db: queue.db, redis, conditions: modeConditions }, input),
  });
  const chainStepGuard = createChainStepGuard(queue.db);
  const escalationTimerGuard = createEscalationTimerGuard(queue.db);

  // 실시간 열람 닫기(#182). 영상 방 지우기는 LiveKit 설정(`LIVEKIT_URL`·`LIVEKIT_API_KEY`·`LIVEKIT_API_SECRET`)이 있을 때만 합니다.
  const liveKit = liveKitConfigFromEnv();
  const liveRooms = liveKit ? createLiveKitRoomService(liveKit) : null;

  // 긴급 큐 처리: `PUSH_SEND`(1차·2차·보호자 알림), `ESCALATION_TIMER`(확인·조치 타이머, #103), `INCIDENT_CLOSED`(종료 후처리, #134),
  // `LINK_EXPIRE`·`LIVE_ROOM_CLOSE`(열람 만료·영상 방 닫기, #182). 다른 종류는 그 이슈가 처리기를 이 등록표에 더합니다.
  const consumer = startQueueConsumer({
    queue: "EMERGENCY",
    db: queue.db,
    sqs: queue.sqs,
    logger,
    handler: createHandlerRegistry({
      PUSH_SEND: createPushSendHandler({
        db: queue.db,
        dispatcher,
        logger,
        dispatchTimeoutSec: config.alert.fcm_timeout_sec,
        ackTokenSecret: env.AUTH_JWT_SECRET,
        sendRetryCount: config.alert.send_retry_count,
      }),
      ESCALATION_TIMER: createEscalationTimerHandler({ db: queue.db, outbox: queue.outbox, registry: phaseRegistry, sendOpsAlert, logger, notifyIncidentUpdated }),
      // 사건 종료 후처리(#134): 영상 중지, 유지 조건이 끝났으면 사건 모드 중지, 종료 알림, 사건 보고서 작업. 유지 판정은 API의 상태 확인과 같은 조건입니다.
      // 실시간 방 닫기·열람 권한 만료(#182): 남은 열람 시간과 관계없이 즉시 닫고 구독한 화면에 `LIVE_CLOSED`(`INCIDENT_CLOSED`).
      INCIDENT_CLOSED: createIncidentClosedHandler({
        db: queue.db,
        redis,
        conditions: modeConditions,
        notifyIncidentUpdated,
        closeLiveView: createCloseLiveView({ db: queue.db, redis, rooms: liveRooms, logger }),
        logger,
      }),
      // 열람 시간이 끝남(#182). 연장된 방의 지난 메시지는 버립니다. 119로 넘기지 않습니다.
      LINK_EXPIRE: createLinkExpireHandler({ db: queue.db, redis, conditions: modeConditions, logger }),
      LIVE_ROOM_CLOSE: createLiveRoomCloseHandler({ db: queue.db, redis, rooms: liveRooms, logger }),
    }),
    // 체인 단계 발송은 보내기 전에 사건이 끝났는지·이전 담당자 앞인지 보고(F-NTF-01 11번, #103 할 일 8),
    // 타이머는 지난 타이머(그 사이 조치 타이머 등록·다음 단계)면 키를 남기지 않고 지웁니다(#103).
    shouldProcess: async (message) => (await chainStepGuard(message)) && (await escalationTimerGuard(message)),
    // 발송 실패는 1번째 뒤 2초, 2번째 뒤 5초 쉬고 다시 받고, 3번째 실패는 DLQ로 갑니다(F-ESC-04 1번, #106).
    retryVisibilitySec: pushRetryVisibilitySec(config.alert),
  });

  // 기기 끊김 감지(#99). heartbeat가 `device.offline_threshold_sec` 동안 없거나 카메라 실패가 이어지는 기기를 끊김으로 적고 단계별로 알립니다.
  // 켜진 직후 같은 시간 동안은 판정을 미뤄, 서버가 꺼져 있던 공백 때문에 모든 기기가 한꺼번에 끊김으로 잡히지 않게 합니다(F-OPS-04 3번).
  const offlineDetector = startOfflineDetector({
    db: queue.db,
    outbox: queue.outbox,
    config,
    sendOpsAlert,
    logger,
    isWithinGrace: () => isWithinStartupGrace(config.device.offline_threshold_sec),
    // 30분 단계에서 대상자 폰에 카메라 꺼짐 안내(`DEVICE_OFFLINE`)를 한 번 보냅니다(#170, F-DEV-04). 연결을 끊은 폰은 빠집니다.
    recipientPhones: recipientPhonesFromDb,
  });

  // 주기 점검(#107). 켜질 때 바로 한 번, 그 뒤 `alert.sweep_interval_sec`마다 마감 시각이 지난 사건을 같은 등록표로 이어 갑니다.
  // 접수되지 않은 119 접수 기록(#292)도 사건 상태와 상관없이 접수만 다시 시도합니다. DLQ 처리기도 같은 점검을 돌립니다(#107 할 일 5).
  const emergencyCallPolicy = emergencyCallPolicyFromConfig(config);
  const sweeper = startEscalationSweep({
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

  // "상태를 볼 수 없음"(#129). 진행 중 낙상 사건의 카메라 좌표가 `alert.unobserved_confirm_sec` 동안 없으면 1·2차에게 동시에 알리고,
  // 좌표가 `alert.unobserved_release_sec` 이상 다시 들어오면 2차 조치 대기로 돌립니다. 켜진 직후 `device.offline_threshold_sec` 동안은 들어가지 않습니다(F-ESC-08 1번).
  const unobservedDetector = startUnobservedDetector({
    db: queue.db,
    outbox: queue.outbox,
    redis,
    alert: config.alert,
    logger,
    isWithinGrace: () => isWithinStartupGrace(config.device.offline_threshold_sec),
    notifyIncidentUpdated,
  });

  // 푸시 전달 실패율 감시(01장 8).
  const pushFailureMonitor = startPushFailureMonitor({ db: queue.db, alert: config.alert, sendOpsAlert, logger });

  return {
    async stop() {
      await pushFailureMonitor.stop();
      await unobservedDetector.stop();
      await sweeper.stop();
      await offlineDetector.stop();
      await consumer.stop();
    },
  };
}
