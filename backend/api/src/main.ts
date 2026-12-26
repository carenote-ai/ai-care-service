import {
  createFallbackOpsAlert,
  createFieldCipherFromEnv,
  probeFieldCipher,
  createLogger,
  startTracing,
  createOpsAlerter,
  createOpsAlertTransportFromEnv,
  createPgDedupe,
  emergencyAuditPolicyFromConfig,
  isStatisticsScreenEnabled,
  loadAppliedConfigForStartupWithAlert,
  opsAlertPolicyFromConfig,
  readLlmModelEnv,
} from "@ai-care/shared";
import { createEmergencyCallFromEnv, createLazyEmergencyEscalation } from "@ai-care/shared/emergency-call";
import { createCallCapGate, createEmergencyCallAdapters, createTimerScheduleFailureHook } from "@ai-care/shared/escalation";
import { recipientPhonesFromDb } from "@ai-care/shared/recipients";
import { createS3DocumentStorage } from "@ai-care/shared/documents";
import { createS3ShadowModelUrlSigner, startServerAliveTicker } from "@ai-care/shared/devices";
import { ALL_QUEUES, startOutboxRuntime } from "@ai-care/shared/queue";
import { syncMlViewSettings } from "@ai-care/shared/db";
import { combineVisitLogChangedHooks, createEmbedderFromEnv, createVisitFlagHook, createVisitLogChangedHook } from "@ai-care/shared/reports";
import { createIoRedis, createMemoryRedisHub, liveKitConfigFromEnv } from "@ai-care/shared/realtime";
import { buildApp } from "./app.js";
import { parseWebOrigins, shouldMarkCookieSecure } from "./auth/index.js";
import { createRecipientDeviceVerifier } from "./recipient-devices/index.js";
import { createDatabase } from "./db/client.js";
import { createDeviceEventService, type DeviceEventsDeps } from "./devices/device-events.service.js";
import { createDevicePushFromEnv } from "./devices/device-push.js";
import { createDeviceTokenVerifier } from "./devices/device-token.js";
import { activateDetectionConfig } from "./devices/device-config.js";
import { readEnv } from "./env.js";
import { createFalseAutoCallCheck } from "./incidents/false-auto-calls.js";
import { createChatGuardrail, createChatLlmFromEnv } from "./chat/llm.js";
import { createReportSearchWithContext } from "./chat/search.service.js";
import { createChatConcurrencyGate, createChatRateLimiter } from "./chat/usage-limit.js";
import { isMockFallEnabled } from "./mock-falls/mock-falls.security.js";
import { createRealtime } from "./realtime/index.js";
import { createLiveService, type LiveService } from "./live/live.service.js";
import { createLiveTicketStore } from "./live/ws-ticket.js";
import { createUserTokenVerifier } from "./realtime/user-token.js";

const env = readEnv();
const logger = createLogger({ service: "api", level: env.LOG_LEVEL });
// OpenTelemetry(F-OPS-03, #168): `OTEL_EXPORTER_OTLP_ENDPOINT`가 있을 때만 켭니다. 수집기 주소는 인프라가 정합니다.
const tracing = startTracing("api");
const database = createDatabase(env.DB_URL, { max: env.DB_POOL_MAX });
// 설정 파일(config/detection.yaml)이 틀리면 어느 키인지 로그에 남기고 켜지지 않습니다. (#78)
// 그때 운영 채널(Discord)에도 알립니다. 같은 파일로 다시 켜져도 한 번만 보냅니다(#95 할 일 5).
// 적용된 프로필 이름은 설정값 조회(#198)가 씁니다.
const appliedConfig = await loadAppliedConfigForStartupWithAlert({ logger, env: process.env, dedupe: createPgDedupe(database.db.$client) });
const config = appliedConfig.config;
// 지금 설정 버전을 보관하고 직전 버전을 읽습니다(#95). 감지 설정 응답과 낙상 점수 재계산이 씁니다.
// 관리자가 고른 낙상 감지 민감도(#673)는 DB에 있어 파드마다 요청 때 읽고, 재계산은 지금·직전에 없는 버전을 DB 보관에서 찾습니다.
const configVersions = await activateDetectionConfig(database.db, appliedConfig);
logger.info("감지 설정 버전", { configVersion: configVersions.current.configVersion, previousConfigVersion: configVersions.previous?.configVersion ?? null, profile: configVersions.profile });
// 학습용 뷰(ml_training_incidents)가 쓰는 다시 열기 시간을 설정 파일 값으로 맞춥니다(#201). 뷰는 설정 파일을 읽지 못합니다.
await syncMlViewSettings(database.db, { reopenWindowMin: config.incident.reopen_window_min });
// 못 보낸 아웃박스 메시지를 다시 보냅니다(outbox.poll_interval_sec마다). 긴급 워커·DLQ 처리기도 각자 같은 일을 합니다. (#85)
// 타이머 메시지를 정한 횟수만큼 큐에 넣지 못하면 다음 단계로 넘깁니다(#103 할 일 5).
// 2단계 예약 실패는 119 접수 공통 함수로 넘깁니다(#104). 그 함수는 운영 알림·실시간이 생긴 뒤에 켜므로 자리만 먼저 꽂아 둡니다.
const emergencyEscalation = createLazyEmergencyEscalation(logger);
const queue = startOutboxRuntime({
  logger,
  config,
  onPublishExhausted: createTimerScheduleFailureHook({ config, logger, escalateTo119: emergencyEscalation.escalateTo119 }),
});
// 서버 생존 신호(#766). 신호가 끊긴 시간은 일일 리포트의 카메라 가동률 분모에서 뺍니다(F-DEV-04).
const serverAlive = startServerAliveTicker({ db: database.db, processId: "api", intervalSec: config.report.server_alive_interval_sec, logger });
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
// 실시간(#101). REDIS_URL이 없으면 프로세스 안 메모리를 쓰므로 서버 1대에서만 맞습니다.
if (!env.REDIS_URL) {
  logger.warn("REDIS_URL이 없어 프로세스 안 메모리로 실시간을 처리함(서버 1대만)", { key: "REDIS_URL" });
}
// 대상자·배정(#90). `_enc` 컬럼 암호화와 로그인 서명 키가 있을 때만 엽니다.
// 암호화는 worker·DLQ 처리기와 같은 공통 함수로 고릅니다(#358): `FIELD_ENCRYPTION_KMS_KEY_ID`가 있으면 KMS, 없으면 로컬 키.
// 운영(`NODE_ENV=production`)에서 KMS 키 ID가 없으면 로컬 키가 있어도 열지 않습니다.
const fieldCipher = createFieldCipherFromEnv("api");
const cipher = fieldCipher.ok ? fieldCipher.cipher : null;
if (fieldCipher.ok) {
  logger.info("`_enc` 암호화 방식", { kind: fieldCipher.kind });
} else {
  logger.warn("`_enc` 암호화 키가 없거나 맞지 않아 대상자 API를 열지 않습니다", { key: fieldCipher.missingKey });
}
// KMS 방식이면 시작 때 `emergency_call` 암호화와 `address` 왕복을 한 번 해 봅니다. 실패해도 멈추지 않고 경고와 운영 알림만 남깁니다(로컬 키는 건너뜀).
void probeFieldCipher({ service: "api", fieldCipher, logger, sendOpsAlert });
// 끊긴 감지 폰에 보내는 FCM `CHECK_STATE`(#1004). `PUSH_PROVIDER=fcm`이고 키가 맞을 때만 보내고, 아니면 보내지 않고 기록만 남깁니다.
const devicePush = await createDevicePushFromEnv({ env, logger, fcmTimeoutSec: config.alert.fcm_timeout_sec });
const redis = env.REDIS_URL ? createIoRedis(env.REDIS_URL, { logger }) : createMemoryRedisHub().client();
const verifyDeviceToken = createDeviceTokenVerifier(env.AUTH_JWT_SECRET);
// 실시간 열람(#182). LiveKit 설정(`LIVEKIT_URL`·`LIVEKIT_API_KEY`·`LIVEKIT_API_SECRET`)이 없으면 영상 없이 스켈레톤 열람만 엽니다.
const liveKit = liveKitConfigFromEnv();
if (!liveKit) {
  logger.warn("LiveKit 설정이 없어 실시간 영상을 끄고 스켈레톤 열람만 엽니다", { key: "LIVEKIT_API_KEY" });
}
const liveTickets = createLiveTicketStore(redis);
// 열람 서비스는 아래(`realtime` 뒤)에서 만듭니다. 실시간 연결은 서비스가 생긴 뒤의 구독부터 받습니다.
let liveService: LiveService | null = null;
const realtime = createRealtime({
  db: database.db,
  redis,
  config,
  logger,
  push: devicePush,
  // 사용자 접근 토큰 검증: 12/10 통합 때 #82의 함수로 바꿉니다.
  verifyUserToken: createUserTokenVerifier(env.AUTH_JWT_SECRET),
  verifyDeviceToken,
  // 좌표로 회복을 적용합니다(#109). 119 뒤 회복의 정상 회복 알림은 아래 119 접수 함수를 씁니다(부를 때 만들어져 있음).
  recovery: {
    outbox: queue.outbox,
    notifyRecovered119: async (incidentId) => {
      if (!emergencyCall) {
        logger.error("119 뒤 회복이지만 119 접수 함수가 켜져 있지 않아 정상 회복을 알리지 못함", { incidentId });
        return;
      }
      await emergencyCall.notifyRecovered(queue.outbox, { incidentId });
    },
  },
  sendOpsAlert,
  // 영상 송출 지시(#185). LiveKit 설정이 없으면 보내지 않습니다.
  stream: { liveKit, outbox: queue.outbox },
  live: {
    consumeTicket: (ticket) => liveTickets.consume(ticket),
    isLiveOpen: async (incidentId) => (liveService ? liveService.isLiveOpen(incidentId) : false),
    onViewEnded: async (input) => liveService?.recordSkeletonViewEnded(input),
  },
});
liveService = createLiveService({
  db: database.db,
  outbox: queue.outbox,
  config,
  logger,
  tickets: liveTickets,
  liveKit,
  onAuditFallback: createFallbackOpsAlert({ sendOpsAlert, logger, intervalMin: emergencyAuditPolicyFromConfig(config).alertIntervalMin }),
  incidentUpdated: realtime.hooks.incidentUpdated,
});
// 119 접수 공통 함수(#104). 담당자의 `CALL_119`(#108)와 도움 요청(#170)이 같은 함수를 씁니다. 암호화 키·`ADMIN_WEB_BASE_URL`이 없으면 켜지 않습니다.
const emergencyCall = createEmergencyCallFromEnv({
  service: "api",
  // 위에서 만든 암호화를 그대로 씁니다(KMS 클라이언트 한 번만, 시작 점검도 위에서 한 번).
  fieldCipher,
  config,
  logger,
  db: database.db,
  sendOpsAlert,
  notifyIncidentUpdated: realtime.incidentUpdated,
  onAuditFallback: createFallbackOpsAlert({ sendOpsAlert, logger, intervalMin: emergencyAuditPolicyFromConfig(config).alertIntervalMin }),
  // 1단계(상한 확인, #105). 담당자 요청(`MANUAL`)과 도움 요청은 막지 않고, 자동 신고(무응답·발송 실패·상태를 볼 수 없음)만 막습니다.
  gate: createCallCapGate({ alert: config.alert, logger, sendOpsAlert, notifyIncidentUpdated: realtime.incidentUpdated }),
});
emergencyEscalation.set(emergencyCall);
// 잘못된 자동 신고 집계(#677, F-INC-04 6번). 오탐 조치·결과 분류 오탐 저장이 커밋된 뒤 세어 기준 이상이면 운영 알림을 보냅니다.
const checkFalseAutoCalls = createFalseAutoCallCheck({ db: database.db, config, sendOpsAlert, logger });
// PDF 업로드(#152). 로그인 서명 키와 S3 `data` 버킷 이름이 있을 때만 엽니다.
// 빈 문자열 설정은 값이 없는 것으로 보고, S3 설정이 틀려도 API는 켜지고 문서 API만 열지 않습니다.
let documentStorage: ReturnType<typeof createS3DocumentStorage> | null = null;
if (env.AUTH_JWT_SECRET && process.env.S3_BUCKET?.trim()) {
  try {
    documentStorage = createS3DocumentStorage(process.env);
  } catch (error) {
    logger.warn("S3 설정이 틀려 문서 API를 열지 않습니다", { key: "S3_BUCKET", reason: error instanceof Error ? error.message : "알 수 없음" });
  }
}
if (!documentStorage) {
  logger.warn("서명 키나 S3 버킷 설정이 없어 문서 API를 열지 않습니다", { key: "S3_BUCKET" });
}
// 섀도 모델 받기(#651). 버킷 이름(`SHADOW_MODEL_BUCKET`, 인프라 #634)과 리전이 없으면(로컬·시연) 모델 받기 API는 404로 답합니다. 버킷 이름은 로그에 남기지 않습니다.
const modelUrlSigner = createS3ShadowModelUrlSigner(process.env);
if (!modelUrlSigner) {
  logger.warn("섀도 모델 버킷이나 리전 설정이 없어 모델 받기 API가 404로 답합니다", { key: "SHADOW_MODEL_BUCKET" });
}
// 감지 이벤트 수신(#100). 점수 재계산은 이벤트에 실린 설정 버전의 값을 씁니다(지금·직전, 없으면 DB 보관, #95·#673). 관리자 모의 낙상(#415)도 같은 처리 함수를 씁니다.
const deviceEvents: DeviceEventsDeps = {
  db: database.db,
  outbox: queue.outbox,
  config,
  resolveFallConfig: configVersions.resolveFallConfig,
  // 서버 현재 설정 버전. 이와 다른 버전의 `MISMATCH`에 사유 `CONFIG_STALE`을 더합니다(#406).
  currentConfigVersion: async () => (await configVersions.currentVersion()).configVersion,
  verifyDeviceToken: createDeviceTokenVerifier(env.AUTH_JWT_SECRET),
  sendOpsAlert,
  logger,
  realtime: realtime.hooks,
  // 낙상 사건을 만든 트랜잭션에서 본인 확인(`SELF_CHECK`)을 보낼 대상자 폰 목록(#170). 연결을 끊은 폰은 빠집니다.
  recipientPhones: recipientPhonesFromDb,
};
// 관리자 모의 낙상(#415). 스위치 `MOCK_FALL_ENABLED`는 기본 꺼짐입니다. 켜졌을 때만 알립니다(운영에서 켤지는 보안 확인 전).
const mockFallEnabled = isMockFallEnabled(env.MOCK_FALL_ENABLED);
if (mockFallEnabled) {
  logger.warn("관리자 모의 낙상이 켜져 있습니다. 실제 담당자에게 긴급 알림과 모의 119가 나갈 수 있습니다", { key: "MOCK_FALL_ENABLED" });
}
// 보고서 질문(#167). API가 LLM을 직접 부르는 예외는 이 챗봇 모듈뿐입니다(F-RPT-02 1번, 부록 B 124번).
// 검색에는 색인(#165)과 같은 임베딩·가명 키가 필요합니다. 없으면 경로는 열고 `LLM_UNAVAILABLE`로 답합니다.
const chatEmbedder = createEmbedderFromEnv(process.env, { timeoutSec: config.chat.llm_timeout_sec });
const chatPseudonymKey = process.env.PSEUDONYM_HMAC_KEY?.trim() ?? "";
// 관리자가 `CHAT`에 고른 모델 별칭(F-ADM-04, #417)은 질문마다 DB에서 읽습니다.
const chatLlm = createChatLlmFromEnv(process.env, { timeoutSec: config.chat.llm_timeout_sec, aliases: { db: database.db, sendOpsAlert, logger } });
if (!chatEmbedder || chatPseudonymKey === "") {
  logger.warn("임베딩이나 가명 키 설정이 없어 보고서 질문이 답하지 못합니다", { key: chatEmbedder ? "PSEUDONYM_HMAC_KEY" : "EMBEDDING_PROVIDER" });
}
if (!chatLlm) {
  logger.warn("LLM 설정이 없어 보고서 질문이 출처 목록만 돌려줍니다", { key: "LLM_PROVIDER" });
}
const app = await buildApp({
  logger,
  checkDatabase: () => database.ping(),
  // 요청 IP를 ALB 뒤 실제 주소로 읽습니다(가입 요청 횟수 제한 #641). 단계 수는 인프라 구성에 맞춘 설정값입니다.
  trustProxyHops: config.http.trust_proxy_hops,
  // API 문서는 개발 환경에서만 엽니다(#898). 배포 이미지는 `NODE_ENV=production`이라 닫힙니다.
  isDocsEnabled: process.env.NODE_ENV !== "production",
  serviceMetricsDb: database.db,
  // 감지 설정(#95). 기기 토큰 확인에 서명 키가 필요하지만, 키가 없으면 검증 함수가 모든 토큰을 거절하므로 늘 등록합니다(이벤트 수신과 같음).
  deviceConfig: {
    db: database.db,
    verifyDeviceToken: createDeviceTokenVerifier(env.AUTH_JWT_SECRET),
    versions: configVersions,
    minSupportedAppVersion: config.device.min_supported_app_version,
    modelUrlSigner,
  },
  // 로그인·토큰·내 정보(#82). 서명 키가 없으면 열지 않습니다.
  auth: env.AUTH_JWT_SECRET
    ? { db: database.db, config, jwtSecret: env.AUTH_JWT_SECRET, webOrigins, secureCookie: shouldMarkCookieSecure(webOrigins), logger }
    : undefined,
  // 담당자 가입 신청·승인·반려(#86). 전화번호 `_enc` 암호화와 로그인 서명 키가 있을 때만 엽니다. 승인 알림은 아웃박스로 보냅니다.
  signup:
    env.AUTH_JWT_SECRET && cipher
      ? {
          db: database.db,
          cipher,
          outbox: queue.outbox,
          logger,
          jwtSecret: env.AUTH_JWT_SECRET,
          // 가입 요청 횟수 제한(#641). 실시간과 같은 Redis에서 셉니다. REDIS_URL이 없으면 서버 1대 안에서만 셉니다.
          rateLimit: {
            redis,
            perMin: config.auth.signup_rate_per_min,
            redisTimeoutSec: config.auth.signup_rate_redis_timeout_sec,
          },
        }
      : undefined,
  // 기관 목록(#86). 인증 없이도 부르지만, 관리자 토큰 확인에 서명 키가 필요합니다.
  agencies: env.AUTH_JWT_SECRET ? { db: database.db, jwtSecret: env.AUTH_JWT_SECRET } : undefined,
  // 설정값 조회(#198)와 낙상 감지 민감도 고르기(#673). 위에서 한 번 읽은 프로필 이름과 값에, 고른 민감도 묶음은 요청 때 DB에서 읽어 덮습니다.
  // 관리자 개요(#191). 큐에 남은 작업 수는 두 큐의 대략값을 더하고, 못 읽으면 개요에서 `null`로 둡니다.
  adminOverview: env.AUTH_JWT_SECRET
    ? {
        db: database.db,
        jwtSecret: env.AUTH_JWT_SECRET,
        config,
        readQueueBacklog: async () => {
          const depth = queue.sqs.approximateDepth;
          if (!depth) return null;
          const counts = await Promise.all(ALL_QUEUES.map((name) => depth.call(queue.sqs, name)));
          return counts.reduce((sum, count) => sum + count, 0);
        },
      }
    : undefined,
  // LLM 모델 별칭(#417): 허용 목록과 처음 값은 환경변수이고 기동 때 한 번 읽습니다. LLM이 꺼져 처음 값이 없으면 별칭 경로를 열지 않습니다.
  settings: env.AUTH_JWT_SECRET ? { db: database.db, jwtSecret: env.AUTH_JWT_SECRET, applied: appliedConfig, llmModels: readLlmModelEnv(process.env) } : undefined,
  testAnalyses: env.AUTH_JWT_SECRET ? { db: database.db, jwtSecret: env.AUTH_JWT_SECRET, applied: appliedConfig } : undefined,
  recipients:
    env.AUTH_JWT_SECRET && cipher
      ? {
          db: database.db,
          config,
          jwtSecret: env.AUTH_JWT_SECRET,
          cipher,
          outbox: queue.outbox,
        }
      : undefined,
  // 서버 없이 본 기록 올리기(#123). 서명 키가 있을 때만 엽니다.
  offlineViewLogs: env.AUTH_JWT_SECRET ? { db: database.db, jwtSecret: env.AUTH_JWT_SECRET } : undefined,
  // 앱 버전 확인(#123). 접근 토큰이 있는 요청의 `X-App-Version`만 봅니다.
  clientVersion: env.AUTH_JWT_SECRET ? { db: database.db, config, jwtSecret: env.AUTH_JWT_SECRET } : undefined,
  // 보호자 초대 코드·연결(#119). 관리자 확인에 서명 키가 필요합니다. 보호자 가입은 위 `signup`이 함께 엽니다.
  guardians: env.AUTH_JWT_SECRET ? { db: database.db, config, jwtSecret: env.AUTH_JWT_SECRET, logger } : undefined,
  // 사건 조회·열람 연장(#130). 대상자 API와 같은 조건(서명 키, `_enc` 암호화 키)에서만 엽니다.
  incidents:
    env.AUTH_JWT_SECRET && cipher
      ? {
          db: database.db,
          config,
          jwtSecret: env.AUTH_JWT_SECRET,
          cipher,
          logger,
          onAuditFallback: createFallbackOpsAlert({ sendOpsAlert, logger, intervalMin: emergencyAuditPolicyFromConfig(config).alertIntervalMin }),
          incidentUpdated: realtime.hooks.incidentUpdated,
          isLiveVideoEnabled: liveKit !== null,
          checkFalseAutoCalls,
        }
      : undefined,
  // 실시간 열람 토큰·연장과 LiveKit webhook(#182). 사건 조회와 같이 로그인 서명 키가 있을 때 엽니다(webhook은 LiveKit 서명으로만 확인).
  live: env.AUTH_JWT_SECRET ? { db: database.db, jwtSecret: env.AUTH_JWT_SECRET, service: liveService } : undefined,
  // 조치 기록(#108). 사건 조회와 같은 조건에서 엽니다. `CALL_119`의 모의 119 접수는 위의 119 접수 함수(`emergencyCall`)를 씁니다.
  actions:
    env.AUTH_JWT_SECRET && cipher
      ? {
          db: database.db,
          outbox: queue.outbox,
          config,
          jwtSecret: env.AUTH_JWT_SECRET,
          logger,
          emergencyCall,
          onAuditFallback: createFallbackOpsAlert({ sendOpsAlert, logger, intervalMin: emergencyAuditPolicyFromConfig(config).alertIntervalMin }),
          incidentUpdated: realtime.hooks.incidentUpdated,
          // 닫은 뒤 확인·출동 확인(#135): 출동 확인 끝의 119 보류 운영 알림, 닫은 뒤 관찰을 시작할 때 사건 모드 다시 켜기.
          sendOpsAlert,
          startIncidentMode: async (input) => {
            await realtime.modes.startIncidentMode({ ...input, sourceDeviceId: null });
          },
          stopIncidentModeIfDone: (input) => realtime.modes.stopIncidentModeIfDone(input),
          checkFalseAutoCalls,
        }
      : undefined,
  // 오탐으로 끝낸 사건 다시 열기(#179). 조치 기록과 같은 조건에서 엽니다. 새 사건의 1차 알림·사건 모드 시작은 감지 이벤트와 같은 실시간 연결점을 씁니다.
  reopenings:
    env.AUTH_JWT_SECRET && cipher
      ? { db: database.db, outbox: queue.outbox, config, jwtSecret: env.AUTH_JWT_SECRET, logger, realtime: realtime.hooks, sendOpsAlert }
      : undefined,
  // 도착·열람 보고와 로그인 전 긴급 띠(#126). `ackToken` 서명과 로그인 확인에 같은 서명 키를 쓰므로 키가 있을 때만 엽니다.
  notifications: env.AUTH_JWT_SECRET
    ? {
        db: database.db,
        outbox: queue.outbox,
        config,
        jwtSecret: env.AUTH_JWT_SECRET,
        ackTokenSecret: env.AUTH_JWT_SECRET,
        logger,
        incidentUpdated: realtime.hooks.incidentUpdated,
      }
    : undefined,
  // 보고서 목록·상세·승인(#141). 승인은 `REPORT_DELIVER`를 아웃박스에 넣습니다(처리기는 워커 #143). 로그인 서명 키가 있을 때만 엽니다.
  reports: env.AUTH_JWT_SECRET
    ? {
        db: database.db,
        outbox: queue.outbox,
        jwtSecret: env.AUTH_JWT_SECRET,
        logger,
        // 전달 현황·재전송·기관 PDF(#143). S3 설정이 없으면 PDF 내려받기만 404입니다.
        delivery: { resendMaxCount: config.report.resend_max_count, attachments: documentStorage },
      }
    : undefined,
  // 푸시 토큰 등록(#97). 로그인 확인에 서명 키가 필요합니다.
  pushTokens: env.AUTH_JWT_SECRET
    ? { db: database.db, jwtSecret: env.AUTH_JWT_SECRET, activation: { outbox: queue.outbox, offlineThresholdSec: config.device.offline_threshold_sec } }
    : undefined,
  documents:
    env.AUTH_JWT_SECRET && documentStorage
      ? { db: database.db, outbox: queue.outbox, config, storage: documentStorage, logger, jwtSecret: env.AUTH_JWT_SECRET }
      : undefined,
  visitLogs: env.AUTH_JWT_SECRET
    ? {
        db: database.db,
        logger,
        backdateDays: config.visit_log.backdate_days,
        jwtSecret: env.AUTH_JWT_SECRET,
        // 보고서 "입력이 바뀜"·`VISIT_LOG_CHANGED`(#116)와 입력 기반 규칙 알림 `VISIT_FLAG`(#187).
        onChanged: combineVisitLogChangedHooks(
          createVisitLogChangedHook({ db: database.db, outbox: queue.outbox }),
          createVisitFlagHook({ db: database.db, outbox: queue.outbox }),
        ),
      }
    : undefined,
  chat: env.AUTH_JWT_SECRET
    ? {
        db: database.db,
        jwtSecret: env.AUTH_JWT_SECRET,
        logger,
        config: config.chat,
        search:
          chatEmbedder && chatPseudonymKey !== ""
            ? createReportSearchWithContext({ db: database.db, embedder: chatEmbedder, pseudonymKey: chatPseudonymKey, config: config.chat })
            : null,
        llm: chatLlm,
        // 규칙 기반 가드레일(보안 SR-03·SR-07). 챗봇은 이 훅이 막으면 "답할 수 없음"으로 답하고 막은 수를 셉니다.
        guardrail: createChatGuardrail({ promptLeakMinChars: config.guardrail.prompt_leak_min_chars, logger }),
        rateLimiter: createChatRateLimiter({ redis, limitPerMin: config.chat.rate_limit_per_min, logger }),
        gate: createChatConcurrencyGate(config.chat.max_concurrency),
        isStatisticsScreenEnabled,
      }
    : undefined,
  // 브라우저 화면의 `Origin`은 `WEB_ORIGINS`만 받습니다(F-LIVE-01, 보안 SR-14·15). `Origin`이 없는 네이티브 연결(감지 앱)은 토큰으로만 봅니다.
  realtime: { gateway: realtime.gateway, deviceState: { db: database.db, verifyDeviceToken, modes: realtime.modes, rechecks: realtime.rechecks }, allowedOrigins: webOrigins },
  deviceEvents,
  // 관리자 모의 낙상(#415). 관리자 확인에 서명 키가 필요합니다.
  mockFalls: env.AUTH_JWT_SECRET
    ? { db: database.db, jwtSecret: env.AUTH_JWT_SECRET, enabled: mockFallEnabled, deviceEvents: createDeviceEventService(deviceEvents), configVersion: configVersions.current.configVersion, logger }
    : undefined,
  // 사건·응답 통계(#190). 사회복지사만 부릅니다. 로그인 서명 키가 있을 때만 엽니다.
  statistics: env.AUTH_JWT_SECRET ? { db: database.db, jwtSecret: env.AUTH_JWT_SECRET } : undefined,
  // 기기 등록 코드(QR)·기기 목록·토큰 폐기(#94). 로그인 서명 키가 있을 때만 엽니다. 폐기하면 그 기기의 열린 실시간 연결을 닫습니다.
  deviceManagement: env.AUTH_JWT_SECRET
    ? {
        db: database.db,
        config,
        logger,
        jwtSecret: env.AUTH_JWT_SECRET,
        disconnectDevice: (deviceId, traceId) => realtime.gateway.disconnectDevices([deviceId], traceId),
      }
    : undefined,
  // 대상자 폰 등록 코드(QR)·등록·현황·연결 끊기(#169). 로그인 서명 키가 있을 때만 엽니다.
  recipientDevices: env.AUTH_JWT_SECRET ? { db: database.db, config, logger, jwtSecret: env.AUTH_JWT_SECRET } : undefined,
  // 도움 요청·취소·본인 확인의 답(#170). 대상자 폰 토큰 확인(#169)과 같은 서명 키가 있을 때만 엽니다. 119 접수는 위의 접수 함수를 사유 `HELP_REQUEST`로 부릅니다.
  helpRequests: env.AUTH_JWT_SECRET
    ? {
        outbox: queue.outbox,
        config,
        logger,
        sendOpsAlert,
        reportHelp119: createEmergencyCallAdapters({ emergencyCall, outbox: queue.outbox, logger }).reportHelp119,
        incidentUpdated: realtime.hooks.incidentUpdated,
        startIncidentMode: async (input) => {
          await realtime.modes.startIncidentMode({ ...input, sourceDeviceId: null });
        },
        verifyRecipientDevice: createRecipientDeviceVerifier({ db: database.db, jwtSecret: env.AUTH_JWT_SECRET }),
      }
    : undefined,
});

async function shutdown(signal: string): Promise<void> {
  logger.info("종료 신호를 받음", { signal });
  await app.close();
  await serverAlive.stop();
  await redis.close();
  await queue.close();
  await database.close();
  await tracing.shutdown();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ port: env.API_PORT, host: "0.0.0.0" });
logger.info("API 서버 시작", { port: env.API_PORT });
