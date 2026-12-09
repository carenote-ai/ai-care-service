import { describe, expect, it } from "vitest";
import { createLogger, loadConfig } from "@ai-care/shared";
import { DLQ_HANDLER_QUEUES, startDlqHandlerOutbox } from "./outbox-runtime.js";

// DLQ 처리기의 아웃박스는 긴급 큐만 다룹니다(#395). DB가 없어도 도는 시험입니다.
// 실제 재발송이 보고서 큐 행을 집지 않는지와 타이머 예약 실패 넘김은 `main.e2e.test.ts`(임시 DB)에서 봅니다.

const logger = createLogger({ service: "test", write: () => undefined });
const config = loadConfig();
// 접속되지 않는 주소. 켜기만 확인하고 바로 닫습니다.
const UNREACHABLE_DB_URL = "postgres://nobody:nothing@127.0.0.1:9/none";

describe("DLQ 처리기 아웃박스의 큐 범위", () => {
  it("주소를 읽고 보내는 큐는 긴급 큐뿐이다", () => {
    expect(DLQ_HANDLER_QUEUES).toEqual(["EMERGENCY"]);
  });

  it("보고서 큐 주소(SQS_REPORT_QUEUE_URL) 없이 DB_URL과 긴급 큐 주소만으로 켜진다", async () => {
    const runtime = startDlqHandlerOutbox({
      logger,
      config,
      env: { DB_URL: UNREACHABLE_DB_URL, SQS_EMERGENCY_QUEUE_URL: "http://127.0.0.1:9/000000000000/ai-care-emergency", AWS_REGION: "ap-northeast-2" },
    });
    await runtime.close();
  });

  it("긴급 큐 주소가 없으면 그 키 이름만 알리고 켜지지 않는다(보고서 큐 주소는 요구하지 않는다)", () => {
    let message = "";
    try {
      startDlqHandlerOutbox({ logger, config, env: { DB_URL: UNREACHABLE_DB_URL, SQS_REPORT_QUEUE_URL: "http://127.0.0.1:9/000000000000/ai-care-report" } });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("SQS_EMERGENCY_QUEUE_URL");
    expect(message).not.toContain("SQS_REPORT_QUEUE_URL");
  });
});
