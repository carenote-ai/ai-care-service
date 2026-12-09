import type { DetectionConfig, Logger } from "@ai-care/shared";
import { createTimerScheduleFailureHook, type EscalateTo119OnScheduleFailure } from "@ai-care/shared/escalation";
import { startOutboxRuntime, type OutboxRuntime, type QueueName } from "@ai-care/shared/queue";

// DLQ 처리기의 아웃박스(#395). DLQ 처리기의 IAM 역할은 긴급 큐에만 보낼 수 있습니다(인프라 구성 3.17).
// 그래서 주소도 긴급 큐(`SQS_EMERGENCY_QUEUE_URL`)만 읽고, 재발송도 긴급 큐 행만 집습니다.
// 보고서 큐 행을 집어 보내면 AccessDenied로 `publish_attempts`가 쌓여 `onPublishExhausted`가 잘못 불릴 수 있습니다(`outbox.ts`의 `publishQueues` 주석).
// 보고서 큐 행은 API의 재발송이 보냅니다. 긴급 워커(`WORKER_QUEUES=emergency`, #357)와 같은 방식입니다.

/** DLQ 처리기가 주소를 읽고 아웃박스로 보내는 큐. */
export const DLQ_HANDLER_QUEUES: readonly QueueName[] = ["EMERGENCY"];

export interface DlqHandlerOutboxOptions {
  logger: Logger;
  config: DetectionConfig;
  /** 기본은 `process.env`. 필요한 값은 `DB_URL`, `SQS_EMERGENCY_QUEUE_URL`(그리고 로컬의 `SQS_ENDPOINT`·`AWS_REGION`)입니다. */
  env?: NodeJS.ProcessEnv;
  /** 2단계 타이머 예약이 계속 실패했을 때 부르는 119 전환(#104). API·긴급 워커와 같은 `createTimerScheduleFailureHook`에 넘깁니다. */
  escalateTo119?: EscalateTo119OnScheduleFailure;
}

/** 긴급 큐만 다루는 아웃박스 런타임을 켭니다. 타이머 예약 실패 넘김(#103·#104)은 그대로 꽂습니다. */
export function startDlqHandlerOutbox(options: DlqHandlerOutboxOptions): OutboxRuntime {
  const { logger, config } = options;
  return startOutboxRuntime({
    logger,
    config,
    ...(options.env ? { env: options.env } : {}),
    queues: DLQ_HANDLER_QUEUES,
    // `publishQueues`는 생략하면 `queues`와 같습니다(긴급 큐만).
    onPublishExhausted: createTimerScheduleFailureHook({
      config,
      logger,
      ...(options.escalateTo119 ? { escalateTo119: options.escalateTo119 } : {}),
    }),
  });
}
