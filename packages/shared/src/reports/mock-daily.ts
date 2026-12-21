import type { LlmRequest } from "../documents/llm.js";
import { parseJsonObject } from "../documents/extraction.js";
import { GUARDIAN_REPORT_SYSTEM_PROMPT, type GuardianInput } from "./prompt.js";

// `LLM_PROVIDER=mock`에서 일일 리포트 요청에 답하는 규칙 기반 구현. 입력 JSON의 값을 문장으로 옮길 뿐이라 문장의 질은 시연 LLM이 정합니다.

interface MockInput {
  date?: string;
  visitLogs?: Array<{ id: string; serviceType?: string | null; health?: string | null; mealStatus?: string | null; medication?: string | null; emotion?: string | null; memo?: string | null }>;
  incidents?: Array<{ id: string; type?: string }>;
  anomalies?: Array<{ code: string; refId: string | null }>;
}

const LABEL = {
  health: { GOOD: "양호", CAUTION: "주의", ABNORMAL: "이상" },
  meal: { CONFIRMED: "확인", SKIPPED: "거름", UNKNOWN: "알 수 없음" },
  medication: { TAKEN: "복용", MISSED: "누락", NOT_APPLICABLE: "해당 없음", UNKNOWN: "알 수 없음" },
  emotion: { STABLE: "안정", DEPRESSED_LONELY: "우울·고독", CRISIS_MENTION: "위기 언급" },
} as const;

const pick = (group: Record<string, string>, value: string | null | undefined): string => (value && value in group ? (group[value] as string) : "기록 없음");

function mockGuardian(input: GuardianInput | null): string {
  const visits = input?.visits.length ?? 0;
  const status = input?.status;
  return JSON.stringify({
    summaryLine: `${visits > 0 ? `안부확인 ${visits}회가 있었습니다.` : "오늘은 안부확인 기록이 없습니다."} 건강 ${status?.health ?? "기록 없음"}, 식사 ${status?.meal ?? "기록 없음"}, 복약 ${status?.medication ?? "기록 없음"}, 정서 ${status?.emotion ?? "기록 없음"}입니다.`,
    recommendations: [],
  });
}

export function mockDailyReportResponder(request: LlmRequest): string {
  const match = /<input>\s*([\s\S]*?)\s*<\/input>/.exec(request.user);
  const parsed = match?.[1] ? parseJsonObject(match[1]) : null;
  if (request.system === GUARDIAN_REPORT_SYSTEM_PROMPT) {
    return mockGuardian(parsed as GuardianInput | null);
  }
  const input = parsed as MockInput | null;
  const logs = input?.visitLogs ?? [];
  const incidents = input?.incidents ?? [];
  const first = logs[0];
  const status = first
    ? `건강 ${pick(LABEL.health, first.health)}, 식사 ${pick(LABEL.meal, first.mealStatus)}, 복약 ${pick(LABEL.medication, first.medication)}, 정서 ${pick(LABEL.emotion, first.emotion)}입니다.`
    : "안부확인 기록이 없습니다.";
  const summaryLine = `${input?.date ?? ""} 대상자A의 안부확인 ${logs.length}건과 사건 ${incidents.length}건을 정리했습니다. ${status}`.trim();
  return JSON.stringify({
    summaryLine,
    visitLogSummaries: logs.map((log) => ({
      visitLogId: log.id,
      text: `대상자A의 안부를 확인했습니다. 건강 ${pick(LABEL.health, log.health)}, 식사 ${pick(LABEL.meal, log.mealStatus)}, 복약 ${pick(LABEL.medication, log.medication)}, 정서 ${pick(LABEL.emotion, log.emotion)}.`,
    })),
    anomalyTexts: [],
    recommendations: [],
  });
}
