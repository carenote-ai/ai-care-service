import { randomUUID } from "node:crypto";
import { MESSAGE_VERSIONS, QueueMessage, type MessageType } from "@ai-care/contracts";
import { isSensitiveKey } from "../redact.js";
import { QUEUE_ALLOWED_TYPES, SQS_MAX_DELAY_SEC, type QueueName } from "./constants.js";

// 공통 봉투 (규약 6-1, 명세 F-NTF-01 5번). 내용에는 개인정보를 넣지 않고 ID만 넣습니다.

export class OutboxInputError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "OutboxInputError";
  }
}

export interface EnvelopeInput {
  type: MessageType;
  /** 종류 이름으로 시작해야 합니다. 형식은 `packages/contracts`의 `idempotencyKey`가 만듭니다. */
  idempotencyKey: string;
  traceId: string;
  incidentId?: string | null;
  payload: Record<string, unknown>;
  messageId?: string;
  now?: Date;
}

function findSensitiveKey(value: unknown, depth = 0): string | null {
  if (value === null || typeof value !== "object" || depth > 8) {
    return null;
  }
  for (const [key, child] of Object.entries(value)) {
    if (isSensitiveKey(key)) {
      return key;
    }
    const found = findSensitiveKey(child, depth + 1);
    if (found) {
      return found;
    }
  }
  return null;
}

/** 봉투를 만들고 `packages/contracts`의 스키마로 검사합니다. 틀리면 `OutboxInputError`입니다. */
export function createEnvelope(input: EnvelopeInput): QueueMessage {
  if (!input.idempotencyKey.startsWith(`${input.type}:`)) {
    throw new OutboxInputError("중복 방지 키는 메시지 종류 이름으로 시작해야 합니다");
  }
  const sensitive = findSensitiveKey(input.payload);
  if (sensitive) {
    // 키 이름만 알립니다. 값은 적지 않습니다.
    throw new OutboxInputError(`내용에 개인정보로 보이는 키가 있습니다: ${sensitive}`);
  }
  const parsed = QueueMessage.safeParse({
    messageId: input.messageId ?? randomUUID(),
    type: input.type,
    version: MESSAGE_VERSIONS[input.type],
    idempotencyKey: input.idempotencyKey,
    traceId: input.traceId,
    incidentId: input.incidentId ?? null,
    createdAt: (input.now ?? new Date()).toISOString(),
    payload: input.payload,
  });
  if (!parsed.success) {
    const paths = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
    throw new OutboxInputError(`메시지 형식이 맞지 않습니다: ${paths.join(", ")}`);
  }
  return parsed.data;
}

/** 큐가 받을 수 없는 종류와 지연 시간을 막습니다. */
export function assertQueueAccepts(queue: QueueName, type: MessageType, delaySec: number): void {
  if (!(QUEUE_ALLOWED_TYPES[queue] as readonly MessageType[]).includes(type)) {
    throw new OutboxInputError(`${queue} 큐는 ${type} 메시지를 받지 않습니다`);
  }
  if (!Number.isInteger(delaySec) || delaySec < 0 || delaySec > SQS_MAX_DELAY_SEC) {
    throw new OutboxInputError("지연 시간이 SQS 한도를 벗어났습니다");
  }
}
