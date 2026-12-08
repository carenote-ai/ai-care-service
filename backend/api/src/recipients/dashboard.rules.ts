import type { DashboardBadge, DashboardItem, DashboardLevel, EscalationPhase, IncidentStatus, IncidentType } from "@ai-care/contracts";

// 대시보드 한 줄의 상태 색·배지·진행 중 사건을 정하는 규칙 (명세 04 F-MON-01 "상태 규칙" 표, 06장 8-4, 이슈 #289). 표를 읽지 않는 순수 함수입니다.
//
// 이 규칙으로 계산하지 못하는 것(값을 만들지 않음):
// - `VISIT_FLAG` 배지와 "오늘 안부확인의 규칙 알림(위기 언급·미수신 2회·음성 이상)"으로 인한 주의: 규칙 알림 이슈(#187)가 만든 뒤에 더합니다.
// - `FALSE_CALL_WARNING` 배지(관리자만, 잘못된 자동 신고 2건): 대시보드 이슈(#161)가 더합니다.

/** 끝나지 않은 사건 한 건. 끝난 사건(`RESOLVED`·`DISMISSED`)은 읽는 쪽에서 이미 뺍니다. */
export interface OpenIncidentFact {
  id: string;
  type: IncidentType;
  status: IncidentStatus;
  timerPhase: EscalationPhase | null;
  detectedAt: Date;
}

export interface DeviceCounts {
  total: number;
  offline: number;
  tooDark: number;
}

export interface DashboardState {
  level: DashboardLevel;
  badges: DashboardBadge[];
  activeIncident: DashboardItem["activeIncident"];
}

/** 배지는 계약(`DashboardBadge`)에 적힌 순서로 내보냅니다. */
const BADGE_ORDER: readonly DashboardBadge[] = [
  "INCIDENT_ACTIVE",
  "INCIDENT_UNOBSERVED",
  "RECOVERY_PENDING",
  "ESCALATED_119",
  "LYING_CHECK",
  "DEVICE_OFFLINE",
  "TOO_DARK",
  "VISIT_FLAG",
  "FALSE_CALL_WARNING",
];

/** 낙상·도움 요청 사건(위험). 누움 확인 요청(`LYING_LONG`)은 주의입니다. */
const isDangerIncident = (incident: OpenIncidentFact): boolean => incident.type !== "LYING_LONG";

function incidentBadges(incident: OpenIncidentFact): DashboardBadge[] {
  if (incident.type === "LYING_LONG") {
    return ["LYING_CHECK"];
  }
  switch (incident.status) {
    case "RECOVERY_PENDING":
      return ["RECOVERY_PENDING"];
    case "ESCALATED_119":
      return ["ESCALATED_119"];
    case "NOTIFYING_1ST":
    case "NOTIFYING_2ND":
      return [incident.timerPhase === "UNOBSERVED" ? "INCIDENT_UNOBSERVED" : "INCIDENT_ACTIVE"];
    default:
      return [];
  }
}

/** 진행 중 사건으로 보여 줄 한 건: 낙상·도움 요청이 먼저이고, 같은 묶음에서는 가장 최근에 감지한 것입니다. */
export function pickActiveIncident(openIncidents: readonly OpenIncidentFact[]): OpenIncidentFact | undefined {
  return [...openIncidents].sort((a, b) => Number(!isDangerIncident(a)) - Number(!isDangerIncident(b)) || b.detectedAt.getTime() - a.detectedAt.getTime())[0];
}

export function dashboardStateOf(input: { openIncidents: readonly OpenIncidentFact[]; devices: DeviceCounts }): DashboardState {
  const { openIncidents, devices } = input;
  const badges = new Set<DashboardBadge>(openIncidents.flatMap(incidentBadges));
  if (devices.offline > 0) {
    badges.add("DEVICE_OFFLINE");
  }
  if (devices.tooDark > 0) {
    badges.add("TOO_DARK");
  }
  const level: DashboardLevel = openIncidents.some(isDangerIncident)
    ? "DANGER"
    : openIncidents.length > 0 || devices.offline > 0
      ? "CAUTION"
      : "NORMAL";
  const active = pickActiveIncident(openIncidents);
  return {
    level,
    badges: BADGE_ORDER.filter((badge) => badges.has(badge)),
    activeIncident: active ? { id: active.id, type: active.type, status: active.status, nextPhase: active.timerPhase } : null,
  };
}
