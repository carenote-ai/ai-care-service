import type { MessageType } from "@ai-care/contracts";
import type { z } from "zod";
import type { OutboxQueue } from "../db/schema/index.js";

/** `outbox_messages.queue` 값. */
export type QueueName = z.infer<typeof OutboxQueue>;

// SQS 규칙에서 오는 고정 값. 시간·횟수 설정은 여기 두지 않고 `config/detection.yaml`의 `outbox.*`를 읽습니다.
// 아래 값은 명세가 값을 정했지만(F-NTF-01) 설정 키는 만들지 않은 것이라 상수로 둡니다.
// 이유: 세 값(롱 폴링 20초, 한 번에 집는 행 10, 지연 한도 900초)은 SQS 서비스 한도에 맞춘 값이라 설정으로 바꿀 일이 없고,
// 읽기 여유 5초는 구현 세부입니다. 설정 키로 올리면 한도를 넘는 값을 넣을 길만 열립니다(#81 설정 키 PR).

/** `ReceiveMessage`의 `WaitTimeSeconds`(롱 폴링). SQS가 받는 최댓값(20초)에 맞춘 값입니다. 명세 F-NTF-01, SQS 검토 7번. */
export const LONG_POLL_WAIT_SEC = 20;

/** HTTP 읽기 제한시간에 더하는 여유. 읽기 제한시간은 롱 폴링 대기보다 길어야 합니다(명세 F-NTF-01). 수치는 구현 세부입니다. */
export const HTTP_READ_MARGIN_SEC = 5;

/** SQS 지연 메시지의 최대값(15분). SQS 서비스 한도 그대로입니다. 이보다 긴 대기는 마감 시각과 주기 점검으로 다룹니다(명세 F-NTF-01, SQS 검토 8번). */
export const SQS_MAX_DELAY_SEC = 900;

/** 재발송 한 번에 집는 행 수. `SendMessageBatch`의 한 번 한도(10건)와 맞춘 값이라 SQS 서비스 한도를 따릅니다. 시간·횟수 설정이 아닙니다. */
export const REPUBLISH_BATCH_SIZE = 10;

/** 큐별로 받을 수 있는 메시지 종류. 긴급 큐에는 LLM을 쓰는 작업을 넣지 않습니다(규약 6-2, 명세 F-NTF-01 4번). */
export const QUEUE_ALLOWED_TYPES = {
  EMERGENCY: ["PUSH_SEND", "ESCALATION_TIMER", "INCIDENT_CLOSED", "LIVE_ROOM_CLOSE", "LINK_EXPIRE"],
  REPORT: ["PUSH_SEND", "REPORT_GENERATE", "REPORT_DELIVER", "DOCUMENT_EXTRACT", "REPORT_REJECTION_ANALYZE", "REPORT_INDEX"],
} as const satisfies Record<QueueName, readonly MessageType[]>;
