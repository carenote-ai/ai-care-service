import { idempotencyKey } from "@ai-care/contracts";
import { createEnvelope } from "../queue/envelope.js";
import type { Outbox } from "../queue/outbox.js";

// 대상자와 날짜로 `REPORT_GENERATE`(일일)를 보고서 큐에 넣습니다 (이슈 #116 할 일 1). 정해진 시각 실행·보충은 #153이 이 함수를 부릅니다.
// 같은 대상자·날짜·판을 두 번 넣어도 중복 방지 키가 같아 한 번만 처리하고, 처리기도 같은 날짜의 보고서가 있으면 만들지 않습니다.

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export interface EnqueueDailyReportInput {
  recipientId: string;
  /** 보고서 대상 날짜 `YYYY-MM-DD` (한국 시간 하루) */
  date: string;
  /** 판 번호. 처음 만들 때는 1 */
  revision?: number;
  traceId: string;
}

export async function enqueueDailyReport(outbox: Outbox, input: EnqueueDailyReportInput): Promise<{ idempotencyKey: string }> {
  if (!DATE_ONLY.test(input.date) || Number.isNaN(Date.parse(`${input.date}T00:00:00Z`))) {
    throw new Error("날짜는 YYYY-MM-DD 형식이어야 합니다");
  }
  const revision = input.revision ?? 1;
  const key = idempotencyKey.reportGenerateDaily(input.recipientId, input.date, revision);
  await outbox.transaction(async (ctx) => {
    await ctx.enqueue({
      queue: "REPORT",
      message: createEnvelope({
        type: "REPORT_GENERATE",
        idempotencyKey: key,
        traceId: input.traceId,
        payload: { reportType: "DAILY", recipientId: input.recipientId, date: input.date, revision },
      }),
    });
  });
  return { idempotencyKey: key };
}
