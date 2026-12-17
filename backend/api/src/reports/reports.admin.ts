import { REPORT_SENSITIVE_SECTIONS, type DailyReportContent, type IncidentReportContent, type ReportType } from "@ai-care/contracts";

// 관리자 토큰에 주는 본문 (명세 04 F-RPT-04, 부록 B 16번, 이슈 #141). 허용 목록으로 하나씩 옮겨 적습니다.
// 건강 상세·감지 근거·메모 원문이 섞일 수 있는 문장(LLM·담당자 입력)은 모두 싣지 않습니다. 열람 범위는 보안 확인 전입니다.

function adminDaily(content: DailyReportContent): Record<string, unknown> {
  return {
    overallStatus: { activity: content.overallStatus.activity, meal: content.overallStatus.meal, mealCount: content.overallStatus.mealCount },
    activity: {
      postureMinutes: content.activity.postureMinutes,
      byCamera: content.activity.byCamera.map((c) => ({ label: c.label, activeMinutes: c.activeMinutes, uptimePct: c.uptimePct, detectableMinutes: c.detectableMinutes })),
      hourly: content.activity.hourly.map((h) => ({ hour: h.hour, activityIndex: h.activityIndex })),
    },
    visitLogs: content.visitLogs.map((v) => ({ serviceName: v.serviceName, startTime: v.startTime, endTime: v.endTime, durationMin: v.durationMin })),
    anomalies: content.anomalies.map((a) => ({ code: a.code, at: a.at })),
    incidents: content.incidents.map((i) => ({ incidentId: i.incidentId, displayNo: i.displayNo, type: i.type, outcome: i.outcome, reportId: i.reportId })),
  };
}

function adminIncident(content: IncidentReportContent): Record<string, unknown> {
  const accident = content.accident;
  return { accident: { accidentTypes: accident.accidentTypes, place: accident.place, occurredAt: accident.occurredAt, foundAt: accident.foundAt } };
}

/** 본문 모양이 맞지 않으면 빈 객체입니다(원문을 그대로 내보내지 않음). */
export function adminContentOf(type: ReportType, content: unknown): Record<string, unknown> | null {
  if (content === null || content === undefined) return null;
  try {
    return type === "DAILY" ? adminDaily(content as DailyReportContent) : adminIncident(content as IncidentReportContent);
  } catch {
    return {};
  }
}

/**
 * 펼치기(#154)로 주는 본문 구성. `REPORT_SENSITIVE_SECTIONS` 허용 목록의 구성만 옮깁니다. 본문이 없으면(생성 중) `null`입니다.
 * 구성이 본문에 없으면 그 구성은 싣지 않습니다.
 */
export function sensitiveSectionsOf(type: ReportType, content: unknown): Record<string, unknown> | null {
  if (content === null || content === undefined || typeof content !== "object") return null;
  const source = content as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const name of REPORT_SENSITIVE_SECTIONS[type]) {
    if (name in source) out[name] = source[name];
  }
  return out;
}
