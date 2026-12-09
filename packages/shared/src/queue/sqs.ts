import { DeleteMessageCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { z } from "zod";
import { HTTP_READ_MARGIN_SEC, LONG_POLL_WAIT_SEC, type QueueName } from "./constants.js";

// 큐 접속. AWS 키는 코드·환경변수에 넣지 않고 SDK 기본 자격 증명을 씁니다(가이드 4). 로컬은 ElasticMQ의 더미 값입니다.

/** 큐별 주소 환경변수 이름. */
export const SQS_QUEUE_URL_KEYS = {
  EMERGENCY: "SQS_EMERGENCY_QUEUE_URL",
  REPORT: "SQS_REPORT_QUEUE_URL",
} as const satisfies Record<QueueName, string>;

/** 모든 큐. `readSqsEnv`·`startOutboxRuntime`에 큐를 정하지 않으면 이 값입니다(API, 지금 동작). 긴급 워커와 DLQ 처리기는 긴급 큐만 정합니다(#357·#395). */
export const ALL_QUEUES: readonly QueueName[] = ["EMERGENCY", "REPORT"];

/**
 * 빈 값(공백만 있는 값 포함)은 값이 없는 것으로 봅니다. `.env.example`의 빈 줄과 `--env-file`, 배포 템플릿은 키를 빈 문자열로 넣습니다.
 * 빈 값을 거부하면 쓰지 않는 큐의 빈 주소 때문에 검사 전체가 실패하고, 필요한 큐 주소까지 "없음"으로 잘못 알립니다.
 */
const optionalValue = z.preprocess((value) => (typeof value === "string" && value.trim() === "" ? undefined : value), z.string().min(1).optional());

const envSchema = z.object({
  SQS_EMERGENCY_QUEUE_URL: optionalValue,
  SQS_REPORT_QUEUE_URL: optionalValue,
  /** 로컬 대체(ElasticMQ) 주소. 운영은 비웁니다. */
  SQS_ENDPOINT: optionalValue,
  AWS_REGION: optionalValue,
});

export interface SqsEnv {
  /** 읽기로 한 큐의 주소만 들어 있습니다. 워커 종류(`WORKER_QUEUES`)에 따라 한 큐만 있을 수 있습니다. */
  urls: Partial<Record<QueueName, string>>;
  endpoint?: string;
  region?: string;
}

/**
 * SQS 접속 값을 읽습니다. `queues`에 적은 큐의 주소만 필수이고, 그 큐의 주소만 돌려줍니다.
 * 정기 워커(`WORKER_QUEUES=report`)는 긴급 큐 주소 없이 켜집니다. 큐를 정하지 않으면 두 큐 모두 필수입니다(지금 동작).
 */
export function readSqsEnv(source: NodeJS.ProcessEnv = process.env, queues: readonly QueueName[] = ALL_QUEUES): SqsEnv {
  const parsed = envSchema.safeParse(source);
  // 값은 적지 않고 키 이름만 알립니다.
  const keys = parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join("."));
  const env = parsed.success ? parsed.data : undefined;
  const urls: Partial<Record<QueueName, string>> = {};
  for (const queue of queues) {
    const url = env?.[SQS_QUEUE_URL_KEYS[queue]];
    if (url) {
      urls[queue] = url;
    } else {
      keys.push(SQS_QUEUE_URL_KEYS[queue]);
    }
  }
  if (!env || keys.length > 0) {
    throw new Error(`환경변수를 확인해 주세요: ${[...new Set(keys)].join(", ")}`);
  }
  return {
    urls,
    ...(env.SQS_ENDPOINT ? { endpoint: env.SQS_ENDPOINT } : {}),
    ...(env.AWS_REGION ? { region: env.AWS_REGION } : {}),
  };
}

/**
 * SDK 자체 재시도는 끕니다(`maxAttempts` 1 = 첫 시도만). 다시 보내기는 아웃박스 재발송이 맡습니다(명세 부록 B 95번).
 * 클라이언트의 HTTP 읽기 제한시간은 롱 폴링 대기(20초)보다 길게 둡니다. 발행의 제한시간은 호출마다 따로 겁니다.
 * 클라이언트는 프로그램마다 하나만 만들어 재사용합니다(가이드 4).
 */
export function createSqsClient(env: Pick<SqsEnv, "endpoint" | "region">): SQSClient {
  return new SQSClient({
    ...(env.endpoint ? { endpoint: env.endpoint } : {}),
    ...(env.region ? { region: env.region } : {}),
    maxAttempts: 1,
    requestHandler: { requestTimeout: (LONG_POLL_WAIT_SEC + HTTP_READ_MARGIN_SEC) * 1000 },
  });
}

export interface ReceivedMessage {
  /** SQS가 붙인 ID. 우리 봉투의 `messageId`와 다릅니다. */
  sqsMessageId: string;
  receiptHandle: string;
  body: string;
  /** 몇 번째로 받았는지(`ApproximateReceiveCount`). */
  receiveCount: number;
}

export interface SqsGateway {
  /** 발행 제한시간(`outbox.publish_timeout_sec`) 안에 응답이 없으면 실패로 던집니다. */
  send(queue: QueueName, body: string, options?: { delaySec?: number }): Promise<void>;
  /** 롱 폴링(`WaitTimeSeconds` 20)으로 받습니다. */
  receive(queue: QueueName, maxMessages: number): Promise<ReceivedMessage[]>;
  delete(queue: QueueName, receiptHandle: string): Promise<void>;
}

export interface SqsGatewayOptions {
  client: SQSClient;
  /** 주소가 없는 큐에 보내거나 받으려 하면 `QueueNotConfiguredError`를 던집니다. */
  urls: Partial<Record<QueueName, string>>;
  /** `config.outbox.publish_timeout_sec` */
  publishTimeoutSec: number;
}

/** 이 프로그램이 주소를 읽지 않은 큐를 쓰려 할 때 던집니다. 큐 이름만 담습니다. */
export class QueueNotConfiguredError extends Error {
  override readonly name = "QueueNotConfiguredError";
  constructor(readonly queue: QueueName) {
    super(`큐 주소를 읽지 않은 큐입니다: ${SQS_QUEUE_URL_KEYS[queue]}`);
  }
}

export function createSqsGateway(options: SqsGatewayOptions): SqsGateway {
  const { client, urls, publishTimeoutSec } = options;
  const urlOf = (queue: QueueName): string => {
    const url = urls[queue];
    if (!url) {
      throw new QueueNotConfiguredError(queue);
    }
    return url;
  };
  return {
    async send(queue, body, sendOptions = {}) {
      const delay = sendOptions.delaySec ?? 0;
      await client.send(
        new SendMessageCommand({
          QueueUrl: urlOf(queue),
          MessageBody: body,
          ...(delay > 0 ? { DelaySeconds: delay } : {}),
        }),
        { abortSignal: AbortSignal.timeout(publishTimeoutSec * 1000) },
      );
    },
    async receive(queue, maxMessages) {
      const out = await client.send(
        new ReceiveMessageCommand({
          QueueUrl: urlOf(queue),
          MaxNumberOfMessages: maxMessages,
          WaitTimeSeconds: LONG_POLL_WAIT_SEC,
          MessageSystemAttributeNames: ["ApproximateReceiveCount"],
        }),
      );
      return (out.Messages ?? []).flatMap((m) =>
        m.MessageId && m.ReceiptHandle && m.Body !== undefined
          ? [
              {
                sqsMessageId: m.MessageId,
                receiptHandle: m.ReceiptHandle,
                body: m.Body,
                receiveCount: Number(m.Attributes?.ApproximateReceiveCount ?? "1"),
              },
            ]
          : [],
      );
    },
    async delete(queue, receiptHandle) {
      await client.send(new DeleteMessageCommand({ QueueUrl: urlOf(queue), ReceiptHandle: receiptHandle }));
    },
  };
}
