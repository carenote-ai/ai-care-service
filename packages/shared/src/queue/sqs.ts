import { DeleteMessageCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { z } from "zod";
import { HTTP_READ_MARGIN_SEC, LONG_POLL_WAIT_SEC, type QueueName } from "./constants.js";

// 큐 접속. AWS 키는 코드·환경변수에 넣지 않고 SDK 기본 자격 증명을 씁니다(가이드 4). 로컬은 ElasticMQ의 더미 값입니다.

const envSchema = z.object({
  SQS_EMERGENCY_QUEUE_URL: z.string().min(1),
  SQS_REPORT_QUEUE_URL: z.string().min(1),
  /** 로컬 대체(ElasticMQ) 주소. 운영은 비웁니다. */
  SQS_ENDPOINT: z.string().min(1).optional(),
  AWS_REGION: z.string().min(1).optional(),
});

export interface SqsEnv {
  urls: Record<QueueName, string>;
  endpoint?: string;
  region?: string;
}

export function readSqsEnv(source: NodeJS.ProcessEnv = process.env): SqsEnv {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    // 값은 적지 않고 키 이름만 알립니다.
    const keys = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
    throw new Error(`환경변수를 확인해 주세요: ${keys.join(", ")}`);
  }
  const env = parsed.data;
  return {
    urls: { EMERGENCY: env.SQS_EMERGENCY_QUEUE_URL, REPORT: env.SQS_REPORT_QUEUE_URL },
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
  urls: Record<QueueName, string>;
  /** `config.outbox.publish_timeout_sec` */
  publishTimeoutSec: number;
}

export function createSqsGateway(options: SqsGatewayOptions): SqsGateway {
  const { client, urls, publishTimeoutSec } = options;
  return {
    async send(queue, body, sendOptions = {}) {
      const delay = sendOptions.delaySec ?? 0;
      await client.send(
        new SendMessageCommand({
          QueueUrl: urls[queue],
          MessageBody: body,
          ...(delay > 0 ? { DelaySeconds: delay } : {}),
        }),
        { abortSignal: AbortSignal.timeout(publishTimeoutSec * 1000) },
      );
    },
    async receive(queue, maxMessages) {
      const out = await client.send(
        new ReceiveMessageCommand({
          QueueUrl: urls[queue],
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
      await client.send(new DeleteMessageCommand({ QueueUrl: urls[queue], ReceiptHandle: receiptHandle }));
    },
  };
}
