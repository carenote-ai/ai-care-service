import { idempotencyKey } from "@ai-care/contracts";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { assertQueueAccepts, createEnvelope, OutboxInputError } from "./envelope.js";
import { QUEUE_ALLOWED_TYPES, SQS_MAX_DELAY_SEC } from "./constants.js";

const notificationId = randomUUID();
const base = {
  type: "PUSH_SEND",
  idempotencyKey: idempotencyKey.pushSend(notificationId),
  traceId: "trace-1",
  payload: { notificationId, step: null, target: "GENERAL" },
} as const;

describe("공통 봉투 (규약 6-1)", () => {
  it("메시지 ID, 종류, 버전, 중복 방지 키, 추적 ID, 사건 ID, 만든 시각, 내용을 갖춘다", () => {
    const message = createEnvelope(base);
    expect(Object.keys(message).sort()).toEqual(
      ["createdAt", "idempotencyKey", "incidentId", "messageId", "payload", "traceId", "type", "version"].sort(),
    );
    expect(message.incidentId).toBeNull();
    expect(message.idempotencyKey).toBe(`PUSH_SEND:${notificationId}`);
  });

  it("내용에는 ID와 구분 값만 있다 (이름·주소·전화번호가 없다)", () => {
    const text = JSON.stringify(createEnvelope(base));
    expect(text).not.toMatch(/name|address|phone|이름|주소|전화/i);
    expect(Object.keys(createEnvelope(base).payload).sort()).toEqual(["notificationId", "step", "target"]);
  });

  it("개인정보로 보이는 키가 내용에 있으면 만들지 않는다", () => {
    for (const key of ["name", "recipientName", "phone", "address", "fcmToken"]) {
      expect(() => createEnvelope({ ...base, payload: { ...base.payload, [key]: "x" } })).toThrow(OutboxInputError);
    }
  });

  it("중복 방지 키에 메시지 종류가 없으면 만들지 않는다", () => {
    expect(() => createEnvelope({ ...base, idempotencyKey: notificationId })).toThrow("종류");
  });

  it("내용 형식이 계약과 다르면 만들지 않는다", () => {
    expect(() => createEnvelope({ ...base, payload: { notificationId: "not-a-uuid", step: null, target: "GENERAL" } })).toThrow(
      "notificationId",
    );
  });
});

describe("큐와 종류 (명세 F-NTF-01 4번)", () => {
  it("긴급 큐는 LLM을 쓰는 보고서 작업을 받지 않는다", () => {
    for (const type of ["REPORT_GENERATE", "REPORT_DELIVER", "DOCUMENT_EXTRACT", "REPORT_REJECTION_ANALYZE", "REPORT_INDEX"] as const) {
      expect(() => assertQueueAccepts("EMERGENCY", type, 0)).toThrow(OutboxInputError);
      expect(() => assertQueueAccepts("REPORT", type, 0)).not.toThrow();
    }
  });

  it("체인 메시지는 보고서 큐로 보내지 않는다", () => {
    expect(() => assertQueueAccepts("REPORT", "ESCALATION_TIMER", 0)).toThrow(OutboxInputError);
    expect(QUEUE_ALLOWED_TYPES.EMERGENCY).toContain("ESCALATION_TIMER");
  });

  it("`PUSH_SEND`는 두 큐 모두로 보낸다 (긴급 채널, 일반 채널)", () => {
    expect(() => assertQueueAccepts("EMERGENCY", "PUSH_SEND", 0)).not.toThrow();
    expect(() => assertQueueAccepts("REPORT", "PUSH_SEND", 0)).not.toThrow();
  });

  it("SQS 지연 한도를 넘는 지연은 막는다 (15분보다 긴 대기는 지연 메시지로 두지 않는다)", () => {
    expect(() => assertQueueAccepts("EMERGENCY", "ESCALATION_TIMER", SQS_MAX_DELAY_SEC)).not.toThrow();
    expect(() => assertQueueAccepts("EMERGENCY", "ESCALATION_TIMER", SQS_MAX_DELAY_SEC + 1)).toThrow(OutboxInputError);
    expect(() => assertQueueAccepts("EMERGENCY", "ESCALATION_TIMER", -1)).toThrow(OutboxInputError);
  });
});
