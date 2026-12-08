import type { AnomalyCode, DailyReportContent, DailyReportLlmOutput } from "@ai-care/contracts";
import { NO_RECORD } from "@ai-care/contracts";
import { kstIsoString } from "./incident-handling.js";
import { detectAnomalies, type AnomalyIncident, type AnomalyVisitLog, type DetectedAnomaly } from "./anomalies.js";

// 일일 리포트 본문 `reports.content` 만들기 (명세 06장 8-1, 04 F-RPT-01 보고서 구성). 코드가 채우는 부분과 AI가 채우는 부분을 나눕니다.
// 중간발표 범위: 활동 요약(구성 3)·카메라 가동률은 자료가 없어 비워 두고 종합 상태의 `activity`를 `NO_RECORD`로 둡니다. 보호자용(`guardian`)은 #140이 채웁니다.

export interface DailyVisitLog extends AnomalyVisitLog {
  serviceType: string | null;
  endTime: string | null;
  mealCount: number | null;
  memo: string | null;
}

export interface DailyIncident extends AnomalyIncident {
  displayNo: string;
  type: DailyReportContent["incidents"][number]["type"];
  outcome: DailyReportContent["incidents"][number]["outcome"];
  reportId: string | null;
}

export interface DailyReportInput {
  date: string;
  recipientName: string;
  visitLogs: readonly DailyVisitLog[];
  incidents: readonly DailyIncident[];
}

export const SERVICE_NAMES: Record<string, string> = {
  VISIT: "안전지원-안부확인-방문 안부확인",
  PHONE: "안전지원-안부확인-전화 안부확인",
};
const DEFAULT_SERVICE_NAME = "안전지원-안부확인";

/** 값이 여러 안부확인에 걸리면 더 주의할 값을 고릅니다(앞쪽이 우선). 값이 하나도 없으면 `NO_RECORD`. */
function worst<T extends string>(values: ReadonlyArray<string | null>, order: readonly T[]): T | typeof NO_RECORD {
  for (const candidate of order) {
    if (values.includes(candidate)) {
      return candidate;
    }
  }
  return NO_RECORD;
}

const minutesOf = (time: string | null): number | null => {
  const match = time ? /^(\d{2}):(\d{2})/.exec(time) : null;
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
};

function durationMin(start: string | null, end: string | null): number | null {
  const from = minutesOf(start);
  const to = minutesOf(end);
  return from !== null && to !== null && to >= from ? to - from : null;
}

export function overallStatus(logs: readonly DailyVisitLog[]): DailyReportContent["overallStatus"] {
  const counts = logs.map((log) => log.mealCount).filter((count): count is number => count !== null);
  return {
    activity: NO_RECORD,
    health: worst(logs.map((log) => log.health), ["ABNORMAL", "CAUTION", "GOOD"] as const) as DailyReportContent["overallStatus"]["health"],
    meal: worst(logs.map((log) => log.mealStatus), ["SKIPPED", "CONFIRMED", "UNKNOWN"] as const) as DailyReportContent["overallStatus"]["meal"],
    mealCount: counts.length > 0 ? counts.reduce((sum, count) => sum + count, 0) : null,
    medication: worst(logs.map((log) => log.medication), ["MISSED", "TAKEN", "NOT_APPLICABLE", "UNKNOWN"] as const) as DailyReportContent["overallStatus"]["medication"],
    emotion: worst(logs.map((log) => log.emotion), ["CRISIS_MENTION", "DEPRESSED_LONELY", "STABLE"] as const) as DailyReportContent["overallStatus"]["emotion"],
  };
}

export function serviceNameOf(serviceType: string | null): string {
  return (serviceType && SERVICE_NAMES[serviceType]) || DEFAULT_SERVICE_NAME;
}

/** AI가 쓴 문장의 근거(basis)가 입력에 있는 ID인지 봅니다. 없는 ID가 하나라도 있으면 그 문장만 버립니다(부록 B 248번). */
function hasValidBasis(basis: readonly string[], allowed: ReadonlySet<string>): boolean {
  return basis.every((id) => allowed.has(id));
}

export interface BuildResult {
  content: DailyReportContent;
  anomalies: DetectedAnomaly[];
}

/** `ai`가 `null`이면 AI 생성 실패로 보고 코드가 채운 부분만 담고 `AI_GENERATION_FAILED`를 붙입니다. */
export function buildDailyReportContent(input: DailyReportInput, ai: DailyReportLlmOutput | null, restore: (text: string) => string = (text) => text): BuildResult {
  const { date, visitLogs, incidents } = input;
  const anomalies = detectAnomalies({ date, visitLogs, incidents, aiFailed: ai === null });
  const allowedBasis = new Set<string>([...visitLogs.map((log) => log.id), ...incidents.map((incident) => incident.id)]);
  const aiSummaries = new Map((ai?.visitLogSummaries ?? []).map((entry) => [entry.visitLogId, entry.text.trim()]));
  const aiAnomalyText = new Map<AnomalyCode, string>();
  for (const entry of ai?.anomalyTexts ?? []) {
    if (entry.text.trim() !== "" && hasValidBasis(entry.basis, allowedBasis) && !aiAnomalyText.has(entry.code)) {
      aiAnomalyText.set(entry.code, restore(entry.text.trim()));
    }
  }
  const services = [...new Set(visitLogs.map((log) => serviceNameOf(log.serviceType)))];

  const content: DailyReportContent = {
    header: {
      who: input.recipientName,
      when: date,
      where: [],
      what: `일일 케어 리포트 (안부확인 ${visitLogs.length}건, 사건 ${incidents.length}건)`,
      how: services.length > 0 ? services.join(", ") : "안부확인 기록 없음",
      why: "그날 확정된 안부확인 기록과 당일 사건을 모아 검토할 수 있게 정리합니다.",
    },
    summaryLine: ai
      ? { text: restore(ai.summaryLine.trim()), source: "AI" }
      : { text: "AI 요약을 만들지 못했습니다. 아래 기록을 직접 확인해 주세요.", source: "AUTO" },
    overallStatus: overallStatus(visitLogs),
    activity: { postureMinutes: { standing: 0, sitting: 0, lying: 0, absent: 0 }, byCamera: [], hourly: [], baseline: null },
    visitLogs: visitLogs.map((log) => {
      const aiText = aiSummaries.get(log.id);
      const memo = log.memo?.trim();
      return {
        visitLogId: log.id,
        serviceName: serviceNameOf(log.serviceType),
        startTime: log.startTime,
        endTime: log.endTime,
        durationMin: durationMin(log.startTime, log.endTime),
        workSummary: aiText ? { text: restore(aiText), source: "AI" as const } : memo ? { text: memo, source: "INPUT" as const } : { text: "메모 없음", source: "AUTO" as const },
      };
    }),
    anomalies: anomalies.map((anomaly) => ({
      code: anomaly.code,
      at: anomaly.at,
      refType: anomaly.refType,
      refId: anomaly.refId,
      // 사건 줄은 사건마다 다른 사실(시각·상태·처리)이라 AI 문장 하나로 덮지 않습니다.
      text: anomaly.code === "INCIDENT_TODAY" ? anomaly.text : (aiAnomalyText.get(anomaly.code) ?? anomaly.text),
    })),
    incidents: incidents.map((incident) => ({
      incidentId: incident.id,
      displayNo: incident.displayNo,
      type: incident.type,
      outcome: incident.outcome,
      reportId: incident.reportId,
      detectedAt: kstIsoString(incident.detectedAt),
      status: incident.status,
      handling: incident.handling,
    })),
    recommendations: (ai?.recommendations ?? [])
      .filter((entry) => entry.text.trim() !== "" && hasValidBasis(entry.basis, allowedBasis))
      .map((entry) => ({ text: restore(entry.text.trim()), basis: entry.basis })),
    guardian: { summaryLine: "", recommendations: [] },
  };
  return { content, anomalies };
}
