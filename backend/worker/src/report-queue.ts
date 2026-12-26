import {
  alertRejectedAllowedModels,
  createFieldCipherFromEnv,
  createLlmModelPicker,
  createLogger,
  readLlmModelEnv,
  type DetectionConfig,
  type FieldCipher,
  type Logger,
  type SendOpsAlert,
} from "@ai-care/shared";
import {
  createDocumentExtractHandler,
  createLlmFromEnv,
  createRuleGuardrail,
  createS3DocumentStorage,
  mockDocumentExtractResponder,
  withLlmModelAliases,
  type DocumentStorage,
  type LlmClient,
} from "@ai-care/shared/documents";
import { JOB_NAMES, runRetentionCleanupJob, runSessionExpiringNoticeJob, startDailyJobScheduler, type DailyJobScheduler } from "@ai-care/shared/jobs";
import {
  createReportGenerateHandler,
  createEmbedderFromEnv,
  createReportDeliverHandler,
  createReportIndexHandler,
  createReportRejectionHandler,
  mockRejectionResponder,
  mockDailyReportResponder,
  mockIncidentReportResponder,
  runDailyReportJob,
  runReportDeliveryJob,
  type ReportIndexDeps,
  type ReportMailQuota,
  type ReportMailSender,
  type ReportPdfRenderer,
} from "@ai-care/shared/reports";
import { createPushSendHandler, pushRetryVisibilitySec, type NotificationDispatcher } from "@ai-care/shared/notification";
import { createHandlerRegistry, startQueueConsumer, type HandlerRegistry, type OutboxRuntime, type QueueConsumer } from "@ai-care/shared/queue";

// 보고서 큐(`REPORT`) 소비자 (이슈 #152 중간발표 범위 4번). 긴급 큐(`EMERGENCY`) 소비자와는 따로 돌고, 같은 `startQueueConsumer`와 처리기 등록표 방식을 씁니다.
// 긴급 큐 처리 경로(`main.ts`의 `PUSH_SEND`·`ESCALATION_TIMER` 등록표와 `shouldProcess`)와 섞지 않습니다. 이 큐의 `PUSH_SEND`는 일반 채널입니다. LLM을 쓰는 일은 이 큐에서만 합니다(규약 6-2).
// `REPORT_GENERATE`(일일 #116, 사건 #159)는 이 소비자에서만 처리합니다. 다른 종류의 처리기는 그 이슈가 `createReportHandlers`에 더합니다.

export interface ReportQueueDeps {
  runtime: Pick<OutboxRuntime, "db" | "sqs" | "outbox">;
  storage: DocumentStorage;
  /** 보고서 전달(#143). `mailer`가 `null`이면 메일 설정이 없는 것으로 보고 기관 전달을 실패로 남깁니다. */
  delivery: { mailer: ReportMailSender | null; pdf: ReportPdfRenderer; maxAttempts: number; mailQuota: ReportMailQuota; sendOpsAlert: SendOpsAlert };
  /** `null`이면 LLM이 꺼진 것으로 보고 문서 추출은 `FAILED`와 원문 텍스트로 끝납니다. */
  llm: LlmClient | null;
  /** `report.generate_retry_count` */
  generateRetryCount: number;
  /** PDF의 숨긴 글자를 빼는 기준(`upload.pdf_hidden_*`, 보안 SR-03). 없으면 빼지 않습니다. */
  hiddenTextRule?: { maxFontPt: number; colorMin: number };
  /** 일일 리포트의 가동률 기준과 서버 꺼짐 판정 간격(`report.low_uptime_pct`, `report.server_down_gap_sec`, #766) */
  uptime?: { lowUptimePct: number; serverDownGapSec: number };
  /** 일일 리포트의 평소 대비 비교 기간과 누움 배수(`lying.baseline_days`, `lying.baseline_ratio`, #189) */
  baseline?: { days: number; ratio: number };
  /** 사건 보고서의 감지 근거에 적는 기준값 */
  fall: DetectionConfig["fall"];
  /** 일반 채널 `PUSH_SEND`(#85의 일반 알림 요청 함수가 만든 것) 발송. 긴급 큐와 같은 발송기를 씁니다(#98). */
  push: {
    dispatcher: NotificationDispatcher;
    alert: DetectionConfig["alert"];
    ackTokenSecret?: string;
  };
  /** 보고서 색인(#165). 임베딩 설정이나 가명 키가 없으면 색인하지 않습니다. */
  index: Pick<ReportIndexDeps, "embedder" | "pseudonymKey" | "chunk">;
  logger: Logger;
}

/** 보고서 큐가 처리하는 메시지 종류별 처리기 */
export function createReportHandlers(deps: ReportQueueDeps): HandlerRegistry {
  return {
    PUSH_SEND: createPushSendHandler({
      db: deps.runtime.db,
      dispatcher: deps.push.dispatcher,
      logger: deps.logger,
      dispatchTimeoutSec: deps.push.alert.fcm_timeout_sec,
      ackTokenSecret: deps.push.ackTokenSecret,
      sendRetryCount: deps.push.alert.send_retry_count,
    }),
    DOCUMENT_EXTRACT: createDocumentExtractHandler({ db: deps.runtime.db, storage: deps.storage, llm: deps.llm, logger: deps.logger, outbox: deps.runtime.outbox, hiddenTextRule: deps.hiddenTextRule }),
    REPORT_GENERATE: createReportGenerateHandler({ db: deps.runtime.db, llm: deps.llm, generateRetryCount: deps.generateRetryCount, uptime: deps.uptime, baseline: deps.baseline, fall: deps.fall, logger: deps.logger }),
    REPORT_REJECTION_ANALYZE: createReportRejectionHandler({ db: deps.runtime.db, llm: deps.llm, generateRetryCount: deps.generateRetryCount, logger: deps.logger }),
    REPORT_INDEX: createReportIndexHandler({ db: deps.runtime.db, ...deps.index, logger: deps.logger }),
    REPORT_DELIVER: createReportDeliverHandler({
      db: deps.runtime.db,
      outbox: deps.runtime.outbox,
      storage: deps.storage,
      logger: deps.logger,
      ...deps.delivery,
    }),
  };
}

/**
 * 환경변수(`LLM_PROVIDER`·`LLM_BASE_URL`·`LLM_MODEL`)로 LLM 클라이언트를 고릅니다. 제한시간은 `report.llm_timeout_sec`입니다.
 * `aliases`를 넘기면 작업마다 관리자가 고른 모델 별칭(`llm_model_settings`)을 읽어 요청의 `model`로 보냅니다(F-ADM-04, #417).
 * 별칭은 작업을 시작할 때(LLM을 부를 때마다) 읽으므로 바꾼 값은 다음 작업부터 씁니다.
 */
export function createLlmForWorker(
  env: NodeJS.ProcessEnv,
  config: DetectionConfig,
  aliases?: { db: Parameters<typeof createLlmModelPicker>[0]["db"]; sendOpsAlert: SendOpsAlert; logger: Logger },
  logger: Logger = aliases?.logger ?? createLogger({ service: "worker" }),
): LlmClient | null {
  const llm = createLlmFromEnv(env, {
    timeoutSec: config.report.llm_timeout_sec,
    mockResponders: { DOCUMENT_EXTRACT: mockDocumentExtractResponder, DAILY_REPORT: mockDailyReportResponder, INCIDENT_REPORT: mockIncidentReportResponder, REPORT_REJECTION: mockRejectionResponder },
    // 규칙 기반 가드레일(보안 SR-03·SR-07). 막음·가림은 이유 코드와 개수만 남깁니다. `aliases`가 없어도 로그는 남깁니다.
    guardrail: createRuleGuardrail({
      promptLeakMinChars: config.guardrail.prompt_leak_min_chars,
      onEvent: (event) => logger.warn("LLM 가드레일 보안 이벤트", { ...event }),
    }),
  });
  const models = readLlmModelEnv(env);
  if (!llm || !aliases || !models) return llm;
  void alertRejectedAllowedModels(models, aliases);
  return withLlmModelAliases(llm, createLlmModelPicker({ ...aliases, models }));
}

/** 보고서 색인(#165)의 임베딩(`EMBEDDING_PROVIDER`·`EMBEDDING_MODEL`)과 가명 키(`PSEUDONYM_HMAC_KEY`). 제한시간은 `report.llm_timeout_sec`입니다. */
export function createIndexDepsForWorker(env: NodeJS.ProcessEnv, config: DetectionConfig): ReportQueueDeps["index"] {
  return {
    embedder: createEmbedderFromEnv(env, { timeoutSec: config.report.llm_timeout_sec }),
    pseudonymKey: env.PSEUDONYM_HMAC_KEY?.trim() || null,
    chunk: config.chat,
  };
}

/**
 * 하루 한 번 도는 정기 작업(#153). 켜질 때 한 번, 그 뒤 `report.daily_batch_time`마다 차례로 돕니다.
 * - 일일 리포트 작업 등록과 최근 7일 보충(할 일 2)
 * - 갱신 토큰 만료 전 로그인 만료 알림(할 일 6)
 * - 보존 기간 삭제(할 일 7)
 * - 보고서 전달 정리: 갇힌 `PENDING` 줄 닫기와 전달 기록이 없는 승인 보고서 재등록(#143 할 일 9)
 * 워커가 여러 대여도 작업마다 `job_runs`로 하루 한 번만 돕니다. 정기 워커는 SQS로 보내는 권한이 없어 아웃박스에 행만 쓰고,
 * API의 재발송이 보고서 큐로 보냅니다(worker-queues.ts).
 * 보존 기간 삭제의 S3 삭제와 전화번호 암호화는 정기 워커 권한이 들어와야 운영에서 됩니다(#482). 그 전에는 그 단계만 실패로 남습니다.
 */
export function startScheduledJobs(deps: {
  runtime: Pick<OutboxRuntime, "db" | "outbox">;
  config: DetectionConfig;
  logger: Logger;
  env: NodeJS.ProcessEnv;
  sendOpsAlert: SendOpsAlert;
}): DailyJobScheduler {
  const { runtime, config, logger } = deps;
  const storage = createStorageForRetention(deps.env, logger);
  const cipher = createCipherForRetention(deps.env, logger);
  return startDailyJobScheduler({
    batchTime: config.report.daily_batch_time,
    logger,
    tasks: [
      { name: JOB_NAMES.REPORT_DELIVERY_REQUEUE, run: ({ runDate }) => runReportDeliveryJob({ db: runtime.db, outbox: runtime.outbox, logger, sendOpsAlert: deps.sendOpsAlert, runDate }) },
      { name: JOB_NAMES.DAILY_REPORT, run: ({ now }) => runDailyReportJob({ db: runtime.db, outbox: runtime.outbox, config, logger, now: () => now }) },
      { name: JOB_NAMES.SESSION_EXPIRING_NOTICE, run: ({ runDate }) => runSessionExpiringNoticeJob({ db: runtime.db, outbox: runtime.outbox, config, logger, runDate }) },
      { name: JOB_NAMES.RETENTION_CLEANUP, run: ({ runDate }) => runRetentionCleanupJob({ db: runtime.db, storage, cipher, config, logger, runDate }) },
    ],
  });
}

/** 보존 기간 삭제의 PDF 단계에 쓰는 S3 저장소. 만들지 못하면 그 단계를 건너뜁니다(이유만 경고, 값은 남기지 않음). */
function createStorageForRetention(env: NodeJS.ProcessEnv, logger: Logger): DocumentStorage | null {
  try {
    return createS3DocumentStorage(env);
  } catch (error) {
    logger.warn("S3 설정이 없어 보존 기간 삭제의 PDF 단계를 건너뜀", { key: "S3_BUCKET", reason: error instanceof Error ? error.message : "알 수 없음" });
    return null;
  }
}

/** 보존 기간 삭제의 사용자 익명화 단계에 쓰는 `_enc` 암호화. 만들지 못하면 그 단계를 건너뜁니다. */
function createCipherForRetention(env: NodeJS.ProcessEnv, logger: Logger): FieldCipher | null {
  const made = createFieldCipherFromEnv("worker", { env });
  if (!made.ok) {
    logger.warn("암호화 설정이 없어 보존 기간 삭제의 사용자 익명화 단계를 건너뜀", { key: made.missingKey });
    return null;
  }
  return made.cipher;
}

export function startReportConsumer(deps: ReportQueueDeps): QueueConsumer {
  return startQueueConsumer({
    queue: "REPORT",
    db: deps.runtime.db,
    sqs: deps.runtime.sqs,
    logger: deps.logger,
    handler: createHandlerRegistry(createReportHandlers(deps)),
    retryVisibilitySec: pushRetryVisibilitySec(deps.push.alert),
  });
}

/**
 * 환경변수로 보고서 소비자를 켭니다. 켜지 못해도 던지지 않고 경고만 남겨, 긴급 큐 소비자가 계속 돌게 합니다.
 * S3 설정이 없거나(`S3_BUCKET` 비어 있음) 틀린 경우 `null`입니다. 빈 문자열은 값이 없는 것으로 봅니다.
 */
export function startReportConsumerFromEnv(env: NodeJS.ProcessEnv, deps: Omit<ReportQueueDeps, "storage">): QueueConsumer | null {
  if (!env.S3_BUCKET?.trim()) {
    deps.logger.warn("S3 버킷 설정이 없어 보고서 큐 소비자를 켜지 않음", { key: "S3_BUCKET" });
    return null;
  }
  try {
    return startReportConsumer({ ...deps, storage: createS3DocumentStorage(env) });
  } catch (error) {
    // 이유(환경변수 이름 목록)만 남깁니다. 값은 남기지 않습니다.
    deps.logger.warn("보고서 큐 소비자를 켜지 못함. 긴급 큐 처리는 계속함", { key: "S3_BUCKET", reason: error instanceof Error ? error.message : "알 수 없음" });
    return null;
  }
}
