// 실패했을 때 어느 단계에서 멈췄는지 사건 이력(`incident_events`)으로 보여 줍니다 (이슈 #110 할 일 3).
// 이력의 `detail`에는 개인정보가 없지만(사건 ID·단계·이유), 혹시 모를 값이 길게 찍히지 않게 키 몇 개만 보여 줍니다.

export interface IncidentSnapshot {
  id: string;
  status: string;
  currentStep: number | null;
  timerPhase: string | null;
  timerDueAt: Date | null;
  recheckResult: string | null;
  isTest: boolean;
  detectedAt: Date;
}

export interface IncidentEventRow {
  kind: string;
  occurredAt: Date;
  detail: Record<string, unknown> | null;
}

const DETAIL_KEYS = ["reason", "fromStep", "toStep", "fromStatus", "toStatus", "result", "trigger", "step", "toMode"] as const;

function sinceStart(start: Date, at: Date): string {
  const sec = (at.getTime() - start.getTime()) / 1000;
  return `${sec >= 0 ? "+" : ""}${sec.toFixed(1)}초`;
}

function shortDetail(detail: Record<string, unknown> | null): string {
  if (!detail) {
    return "";
  }
  const parts: string[] = [];
  for (const key of DETAIL_KEYS) {
    const value = detail[key];
    if (value !== undefined && value !== null && (typeof value === "string" || typeof value === "number" || typeof value === "boolean")) {
      parts.push(`${key}=${String(value)}`);
    }
  }
  return parts.join(" ");
}

/** 사건 한 건의 현재 상태와 이력을 사람이 읽을 줄들로 만듭니다. */
export function formatTimeline(incident: IncidentSnapshot, events: readonly IncidentEventRow[]): string[] {
  const lines = [
    `사건 ${incident.id}: 상태 ${incident.status}, 단계 ${incident.currentStep ?? "-"}, 타이머 ${incident.timerPhase ?? "-"}` +
      (incident.timerDueAt ? ` (${sinceStart(incident.detectedAt, incident.timerDueAt)})` : "") +
      `, 재확인 결과 ${incident.recheckResult ?? "-"}, 시험 표시 ${incident.isTest ? "있음" : "없음"}`,
  ];
  if (events.length === 0) {
    lines.push("  사건 이력 없음: 사건만 만들어지고 체인이 한 단계도 나아가지 않았습니다(워커가 떠 있는지, 큐 주소가 맞는지 보세요)");
  }
  for (const event of events) {
    const detail = shortDetail(event.detail);
    lines.push(`  ${sinceStart(incident.detectedAt, event.occurredAt).padStart(9)}  ${event.kind}${detail ? `  ${detail}` : ""}`);
  }
  return lines;
}
