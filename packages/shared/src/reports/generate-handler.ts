import type { MessageHandler } from "../queue/consumer.js";
import { createDailyReportHandler, type DailyReportOutcome } from "./daily-handler.js";
import { createIncidentReportHandler, type IncidentReportDeps, type IncidentReportOutcome } from "./incident-handler.js";

// `REPORT_GENERATE` 하나를 본문의 `reportType`으로 일일(#116)·사건(#159) 처리기에 나눕니다.

type Outcome = { type: "DAILY"; value: DailyReportOutcome } | { type: "INCIDENT"; value: IncidentReportOutcome };

export function createReportGenerateHandler(deps: IncidentReportDeps): MessageHandler<Outcome, void> {
  const daily = createDailyReportHandler(deps);
  const incident = createIncidentReportHandler(deps);
  return {
    async execute(message) {
      return (message.payload as { reportType?: unknown } | null)?.reportType === "INCIDENT"
        ? { type: "INCIDENT", value: await incident.execute(message) }
        : { type: "DAILY", value: await daily.execute(message) };
    },
    async commit(tx, message, outcome) {
      if (outcome.type === "INCIDENT") {
        await incident.commit?.(tx, message, outcome.value);
      } else {
        await daily.commit?.(tx, message, outcome.value);
      }
    },
  };
}
