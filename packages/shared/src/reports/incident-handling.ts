import type { ActionType, EmergencyCallTrigger, IncidentHandling, IncidentStatus, IncidentType, RecheckResult } from "@ai-care/contracts";
import { kstTimeLabel } from "../incident/kst.js";

// 일일 리포트의 사건 한 줄(명세 04 F-RPT-01 구성 5·6). 사건의 처리(`IncidentHandling`)를 고르고 "14:57 낙상 의심 · 119 신고됨 · 담당자 무응답으로 자동 신고"를 만듭니다.
// 상태 문구는 보고서용이라 사건 목록(`ST-030`)의 문구와 다릅니다. 진행 중인 세 상태를 "진행 중" 하나로 묶습니다.

export const REPORT_INCIDENT_TYPE_LABEL: Record<IncidentType, string> = {
  FALL: "낙상 의심",
  HELP_REQUEST: "도움 요청",
  LYING_LONG: "장시간 누움",
};

export const REPORT_INCIDENT_STATUS_LABEL: Record<IncidentStatus, string> = {
  NOTIFYING_1ST: "진행 중",
  NOTIFYING_2ND: "진행 중",
  RECOVERY_PENDING: "진행 중",
  ESCALATED_119: "119 신고됨",
  RESOLVED: "조치 완료",
  DISMISSED: "오탐 종료",
};

export const INCIDENT_HANDLING_LABEL: Record<IncidentHandling, string> = {
  ON_SITE: "현장 대응",
  FALSE_ALARM: "오탐 처리",
  CALL_119_MANUAL: "담당자 119 신고",
  CALL_119_NO_RESPONSE: "담당자 무응답으로 자동 신고",
  CALL_119_UNOBSERVED: "상태 확인 불가로 자동 신고",
  CALL_119_HELP_REQUEST: "도움 요청으로 자동 신고",
  RECOVERED: "회복 확인",
  PENDING: "조치 전",
};

const BY_TRIGGER: Record<EmergencyCallTrigger, IncidentHandling> = {
  MANUAL: "CALL_119_MANUAL",
  NO_RESPONSE: "CALL_119_NO_RESPONSE",
  PUSH_FAILED: "CALL_119_NO_RESPONSE",
  UNOBSERVED: "CALL_119_UNOBSERVED",
  HELP_REQUEST: "CALL_119_HELP_REQUEST",
};

const BY_ACTION: Partial<Record<ActionType, IncidentHandling>> = {
  ON_SITE: "ON_SITE",
  FALSE_ALARM: "FALSE_ALARM",
  CALL_119: "CALL_119_MANUAL",
};

export interface IncidentHandlingInput {
  status: IncidentStatus;
  recheckResult: RecheckResult | null;
  /** 119 접수 사유(`emergency_calls.trigger`). 접수가 없으면 `null`. */
  emergencyTrigger: EmergencyCallTrigger | null;
  /** 담당자 조치(`incident_actions.action_type`)를 시각 순으로. `ESCALATE_CHAIN`은 처리로 보지 않습니다. */
  actionTypes: readonly ActionType[];
}

/**
 * 처리 고르기. ① 119 접수 사유 ② 마지막 담당자 조치(현장 대응·오탐·119 신고) ③ 오탐 종료 ④ 재확인 회복이나 조치 완료 ⑤ 조치 전.
 */
export function decideIncidentHandling(input: IncidentHandlingInput): IncidentHandling {
  if (input.emergencyTrigger) {
    return BY_TRIGGER[input.emergencyTrigger];
  }
  for (let i = input.actionTypes.length - 1; i >= 0; i -= 1) {
    const handling = BY_ACTION[input.actionTypes[i]!];
    if (handling) {
      return handling;
    }
  }
  if (input.status === "DISMISSED") {
    return "FALSE_ALARM";
  }
  if (input.recheckResult === "RECOVERED" || input.status === "RESOLVED") {
    return "RECOVERED";
  }
  return "PENDING";
}

/** "14:57 낙상 의심 · 119 신고됨 · 담당자 무응답으로 자동 신고" (한국 시각 · 종류 · 상태 · 처리) */
export function incidentLineText(incident: { detectedAt: Date; type: IncidentType; status: IncidentStatus; handling: IncidentHandling }): string {
  return [
    `${kstTimeLabel(incident.detectedAt)} ${REPORT_INCIDENT_TYPE_LABEL[incident.type]}`,
    REPORT_INCIDENT_STATUS_LABEL[incident.status],
    INCIDENT_HANDLING_LABEL[incident.handling],
  ].join(" · ");
}

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** 한국 시각에 오프셋을 붙인 ISO 8601(`2026-12-09T14:57:03+09:00`). */
export function kstIsoString(at: Date): string {
  return `${new Date(at.getTime() + KST_OFFSET_MS).toISOString().slice(0, 19)}+09:00`;
}
