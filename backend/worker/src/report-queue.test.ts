import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createLogger, loadConfig } from "@ai-care/shared";
import { createMemoryDocumentStorage } from "@ai-care/shared/documents";
import {
  assertQueueAccepts,
  createEnvelope,
  createHandlerRegistry,
  OutboxInputError,
  QUEUE_ALLOWED_TYPES,
  UnhandledMessageTypeError,
  type OutboxRuntime,
} from "@ai-care/shared/queue";
import { createLlmForWorker, createReportHandlers, startReportConsumer } from "./report-queue.js";

// 이슈 #152: 워커에 보고서 큐 소비자를 더해도 긴급 큐 처리 경로(체인)는 바뀌지 않습니다.

const logger = createLogger({ service: "test", write: () => undefined });
const config = loadConfig();
const runtime = { db: {} as OutboxRuntime["db"], sqs: {} as OutboxRuntime["sqs"] };
const deps = { runtime, storage: createMemoryDocumentStorage(), llm: null, logger };
const mainSource = readFileSync(new URL("./main.ts", import.meta.url), "utf8");

describe("보고서 큐 소비자와 긴급 큐의 분리", () => {
  it("보고서 큐 처리기는 문서 추출·일일 리포트 생성만 갖고, 체인 메시지(PUSH_SEND·ESCALATION_TIMER)는 처리하지 않는다", () => {
    expect(Object.keys(createReportHandlers(deps))).toEqual(["DOCUMENT_EXTRACT", "REPORT_GENERATE"]);
    const registry = createHandlerRegistry(createReportHandlers(deps));
    for (const type of ["PUSH_SEND", "ESCALATION_TIMER"] as const) {
      const message = createEnvelope({
        type,
        idempotencyKey: `${type}:x`,
        traceId: "trace-1",
        payload: type === "PUSH_SEND" ? { notificationId: "00000000-0000-4000-8000-000000000001", step: null, target: "GENERAL" } : { step: 1, phase: "READ", seq: 0, dueAt: "2026-12-09T00:00:00+09:00" },
      });
      // 등록하지 않은 종류는 처리하지 않고 던져서, 소비자가 메시지를 지우지 않고 둡니다.
      expect(() => registry.execute(message)).toThrow(UnhandledMessageTypeError);
    }
  });

  it("긴급 큐에는 문서 추출·보고서 메시지를 넣을 수 없고 보고서 큐는 받는다", () => {
    for (const type of ["DOCUMENT_EXTRACT", "REPORT_GENERATE", "REPORT_DELIVER"] as const) {
      expect(() => assertQueueAccepts("EMERGENCY", type, 0)).toThrow(OutboxInputError);
      expect(() => assertQueueAccepts("REPORT", type, 0)).not.toThrow();
    }
    expect(QUEUE_ALLOWED_TYPES.EMERGENCY).not.toContain("DOCUMENT_EXTRACT");
  });

  it("보고서 소비자는 REPORT 큐만 읽는다", async () => {
    const polled: string[] = [];
    const consumer = startReportConsumer({
      ...deps,
      runtime: {
        db: runtime.db,
        sqs: {
          receive: async (queue: string) => {
            polled.push(queue);
            await new Promise((resolve) => setTimeout(resolve, 5));
            return [];
          },
          delete: async () => undefined,
        } as unknown as OutboxRuntime["sqs"],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    await consumer.stop({ timeoutMs: 500 });
    expect(polled.length).toBeGreaterThan(0);
    expect(new Set(polled)).toEqual(new Set(["REPORT"]));
  });

  it("main.ts: 긴급 큐 소비자는 하나뿐이고 PUSH_SEND·ESCALATION_TIMER 처리기와 체인 확인(shouldProcess)을 그대로 갖는다", () => {
    expect(mainSource.match(/startQueueConsumer\(/g)).toHaveLength(1);
    expect(mainSource.match(/queue: "EMERGENCY"/g)).toHaveLength(1);
    expect(mainSource).not.toMatch(/queue: "REPORT"/);
    const block = mainSource.slice(mainSource.indexOf('queue: "EMERGENCY"'), mainSource.indexOf("// 보고서 큐 처리(#152)"));
    expect(block).toContain("PUSH_SEND: createPushSendHandler");
    expect(block).toContain("ESCALATION_TIMER: createEscalationTimerHandler");
    expect(block).toContain("shouldProcess: async (message) => (await chainStepGuard(message)) && (await escalationTimerGuard(message))");
    expect(block).not.toContain("DOCUMENT_EXTRACT");
    expect(block).not.toContain("REPORT_GENERATE");
    expect(mainSource).toContain("startReportConsumer(");
  });
});

describe("LLM 선택", () => {
  it("보고서 큐의 REPORT_GENERATE 처리기는 보고서 큐 소비자에만 있고 긴급 큐 소비자(main.ts)의 등록표에는 없다", () => {
    expect(mainSource).not.toMatch(/REPORT_GENERATE|createDailyReportHandler|@ai-care\/shared\/reports/);
    expect(QUEUE_ALLOWED_TYPES.EMERGENCY).not.toContain("REPORT_GENERATE");
  });

  it("LLM_PROVIDER=mock이면 가짜 구현, 비어 있으면 꺼짐", () => {
    expect(createLlmForWorker({ LLM_PROVIDER: "mock" }, config)?.modelName).toBe("mock");
    expect(createLlmForWorker({}, config)).toBeNull();
  });

  it("LLM_PROVIDER=mock이면 일일 리포트 요청에도 답한다", async () => {
    const answer = await createLlmForWorker({ LLM_PROVIDER: "mock" }, config)?.complete({ task: "DAILY_REPORT", system: "s", user: '<input>{"date":"2026-12-09","visitLogs":[],"incidents":[],"anomalies":[]}</input>' });
    expect(JSON.parse(answer ?? "{}")).toMatchObject({ summaryLine: expect.any(String), visitLogSummaries: [] });
  });
});
