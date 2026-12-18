import type { AnomalyCode, IncidentHandling, IncidentStatus, IncidentType } from "@ai-care/contracts";
import type { LyingDoubled } from "./baseline.js";
import { incidentLineText, kstIsoString } from "./incident-handling.js";

// 이상 소견 판정 (명세 04 F-RPT-01 이상 소견 목록, 이슈 #116 할 일 5). 확정된 안부확인의 값과 당일 사건만 보고 판정합니다.
// 알림 발송(#187)과는 관계없습니다. `LOW_UPTIME`은 카메라 가동률이 `report.low_uptime_pct` 미만인 카메라마다 붙입니다(#766). 기준값을 넘기지 않으면 판정하지 않습니다. `LYING_DOUBLED`는 누움 시간이 최근 평균의 기준 배수 이상일 때 하나 붙입니다(#189, `compareWithBaseline`). 이 표시로 알림을 보내지 않습니다.

/** 판정에 쓰는 확정 안부확인의 값 */
export interface AnomalyVisitLog {
  id: string;
  startTime: string | null;
  health: string | null;
  mealStatus: string | null;
  medication: string | null;
  emotion: string | null;
  specialNote: string | null;
  callResult: string | null;
  voiceAbnormality: string | null;
}

export interface AnomalyIncident {
  id: string;
  detectedAt: Date;
  type: IncidentType;
  status: IncidentStatus;
  handling: IncidentHandling;
}

export interface DetectedAnomaly {
  code: AnomalyCode;
  refType: "VISIT_LOG" | "INCIDENT" | null;
  refId: string | null;
  /** 안부확인의 시작 시각 또는 사건 감지 시각(오프셋을 붙인 ISO 8601). 알 수 없으면 `null`. */
  at: string | null;
  /** 코드가 쓰는 한국어 문장. AI 문장이 쓸 수 없을 때 이 문장을 씁니다. 사건(`INCIDENT_TODAY`)은 사건마다 "시각 종류 · 상태 · 처리" 한 줄이고 AI 문장으로 바꾸지 않습니다. */
  text: string;
}

const RULES: Array<{ code: AnomalyCode; when: (log: AnomalyVisitLog) => boolean; text: string }> = [
  { code: "HEALTH_ABNORMAL", when: (log) => log.health === "ABNORMAL", text: "건강 상태가 '이상'으로 확인되었습니다." },
  { code: "MEDICATION_MISSED", when: (log) => log.medication === "MISSED", text: "복약이 '누락'으로 확인되었습니다." },
  { code: "MEAL_SKIPPED", when: (log) => log.mealStatus === "SKIPPED", text: "식사를 '거름'으로 확인되었습니다." },
  {
    code: "EMOTION_CONCERN",
    when: (log) => log.emotion === "DEPRESSED_LONELY" || log.emotion === "CRISIS_MENTION",
    text: "정서가 '우울·고독' 또는 '위기 언급'으로 확인되었습니다.",
  },
  { code: "CALL_UNANSWERED", when: (log) => log.callResult === "MISSED", text: "전화 안부확인에서 전화를 받지 않았습니다." },
  { code: "VOICE_ABNORMAL", when: (log) => log.voiceAbnormality !== null && log.voiceAbnormality !== "NONE", text: "통화 중 음성 이상이 확인되었습니다." },
  { code: "SPECIAL_NOTE", when: (log) => log.specialNote === "PRESENT", text: "특이사항이 '있음'으로 기록되었습니다." },
];

/** 판정에 쓰는 카메라 한 대의 그날 가동률 */
export interface AnomalyCamera {
  label: string;
  /** 0~1. 분모가 0이면 `null`이며 판정하지 않습니다. */
  uptimeRatio: number | null;
}

export const AI_FAILED_TEXT = "AI 문장 생성에 실패해 코드가 채운 부분만 담았습니다. 검토자가 직접 확인해 주세요.";

/** 안부확인 시작 시각을 그날의 한국 시각으로 바꿉니다. 형식이 맞지 않으면 `null`. */
export function visitLogInstant(date: string, startTime: string | null): string | null {
  const match = startTime ? /^(\d{2}):(\d{2})/.exec(startTime) : null;
  return match ? `${date}T${match[1]}:${match[2]}:00+09:00` : null;
}

/** 문장에 쓰는 가동률(%). 반올림하면 79.6%가 "80%로 기준 80% 미만"이 되어 판정과 모순되므로 소수 둘째 자리부터 버립니다. 소수 첫째 자리가 0이면 정수로 씁니다. */
function uptimePctText(ratio: number): string {
  return String(Math.floor(ratio * 1000) / 10);
}

export function detectAnomalies(input: {
  date: string;
  visitLogs: readonly AnomalyVisitLog[];
  incidents: readonly AnomalyIncident[];
  aiFailed: boolean;
  cameras?: readonly AnomalyCamera[];
  /** `report.low_uptime_pct`. 없으면 `LOW_UPTIME`을 판정하지 않습니다(코드에 기본값을 두지 않음). */
  lowUptimePct?: number;
  /** 평소 대비 누움 시간이 기준 배수 이상일 때만 값이 있습니다(`compareWithBaseline`). */
  lyingDoubled?: LyingDoubled | null;
}): DetectedAnomaly[] {
  const found: DetectedAnomaly[] = [];
  for (const incident of input.incidents) {
    found.push({ code: "INCIDENT_TODAY", refType: "INCIDENT", refId: incident.id, at: kstIsoString(incident.detectedAt), text: incidentLineText(incident) });
  }
  for (const log of input.visitLogs) {
    for (const rule of RULES) {
      if (rule.when(log)) {
        found.push({ code: rule.code, refType: "VISIT_LOG", refId: log.id, at: visitLogInstant(input.date, log.startTime), text: rule.text });
      }
    }
  }
  if (input.lowUptimePct !== undefined) {
    for (const camera of input.cameras ?? []) {
      if (camera.uptimeRatio !== null && camera.uptimeRatio < input.lowUptimePct / 100) {
        found.push({ code: "LOW_UPTIME", refType: null, refId: null, at: null, text: `카메라 '${camera.label}'의 가동률이 ${uptimePctText(camera.uptimeRatio)}%로 기준 ${input.lowUptimePct}% 미만입니다.` });
      }
    }
  }
  if (input.lyingDoubled) {
    const { ratio, threshold, days } = input.lyingDoubled;
    // 반올림하면 기준과 모순되는 숫자가 나올 수 있어 가동률 문장처럼 소수 둘째 자리부터 버립니다.
    found.push({ code: "LYING_DOUBLED", refType: null, refId: null, at: null, text: `누워 있던 시간이 최근 ${days}일 평균의 ${Math.floor(ratio * 10) / 10}배로 기준 ${threshold}배 이상입니다.` });
  }
  if (input.aiFailed) {
    found.push({ code: "AI_GENERATION_FAILED", refType: null, refId: null, at: null, text: AI_FAILED_TEXT });
  }
  return found;
}
