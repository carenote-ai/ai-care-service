import type { DashboardBadge, DashboardItem, DashboardLevel, EscalationPhase, IncidentStatus, IncidentType } from "@ai-care/contracts";

// 대시보드 한 줄의 상태 색·배지·진행 중 사건을 정하는 규칙 (명세 04 F-MON-01 "상태 규칙" 표, 06장 8-4, 이슈 #289). 표를 읽지 않는 순수 함수입니다.
//
// "오늘 안부확인의 규칙 알림(위기 언급·미수신 2회·음성 이상)"은 #187의 알림 발송과 관계없이 오늘 확정 기록의 값으로 계산해
// `VISIT_FLAG` 배지와 주의로 냅니다(이슈 #161). 기록을 읽는 쪽이 `hasVisitFlag`로 넘깁니다.
//
// 이 규칙으로 계산하지 못하는 것(값을 만들지 않음):
// - `FALSE_CALL_WARNING` 배지(관리자만, 잘못된 자동 신고 2건): #161 범위 밖이라 만들지 않습니다(PR 본문에 남김).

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

/**
 * 안부확인의 "전화 미수신 2회 이상" 기준(명세 04 F-VLOG-07, F-MON-01 상태 규칙 표).
 * 명세 표에 적힌 값인데 `config/detection.yaml`에 이 값의 키가 없어 키를 지어내지 않고 상수로 둡니다(PR 본문 "확인이 필요한 점").
 */
export const VISIT_FLAG_MISSED_CALL_COUNT = 2;

/** 오늘 확정한 안부확인 기록 한 건의 규칙 알림 값(정서 "위기 언급", 미수신 2회 이상, 음성 이상). */
export interface VisitFlagFact {
  emotion: string | null;
  missedCallCount: number | null;
  voiceAbnormality: string | null;
}

/** 명세 F-VLOG-07 표의 세 조건 가운데 하나라도 맞으면 참입니다. 음성 이상은 "없음"(`NONE`)이 아닌 값(발음 어눌·반응 지연·기타)입니다. */
export function isVisitFlagged(log: VisitFlagFact): boolean {
  return (
    log.emotion === "CRISIS_MENTION" ||
    (log.missedCallCount !== null && log.missedCallCount >= VISIT_FLAG_MISSED_CALL_COUNT) ||
    (log.voiceAbnormality !== null && log.voiceAbnormality !== "NONE")
  );
}

export function dashboardStateOf(input: { openIncidents: readonly OpenIncidentFact[]; devices: DeviceCounts; hasVisitFlag?: boolean }): DashboardState {
  const { openIncidents, devices } = input;
  const hasVisitFlag = input.hasVisitFlag ?? false;
  const badges = new Set<DashboardBadge>(openIncidents.flatMap(incidentBadges));
  if (devices.offline > 0) {
    badges.add("DEVICE_OFFLINE");
  }
  if (devices.tooDark > 0) {
    badges.add("TOO_DARK");
  }
  if (hasVisitFlag) {
    badges.add("VISIT_FLAG");
  }
  const level: DashboardLevel = openIncidents.some(isDangerIncident)
    ? "DANGER"
    : openIncidents.length > 0 || devices.offline > 0 || hasVisitFlag
      ? "CAUTION"
      : "NORMAL";
  const active = pickActiveIncident(openIncidents);
  return {
    level,
    badges: BADGE_ORDER.filter((badge) => badges.has(badge)),
    activeIncident: active ? { id: active.id, type: active.type, status: active.status, nextPhase: active.timerPhase } : null,
  };
}
