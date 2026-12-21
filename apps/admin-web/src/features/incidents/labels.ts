// 사건·119·발송 실패 화면(`AD-060`~`AD-062`)이 함께 쓰는 한국어 이름과 타임라인 문구. 이름은 명세 01장 4의 것입니다.
import type {
  ActionType,
  CloseMethod,
  DlqResult,
  EmergencyCallResult,
  EmergencyCallTrigger,
  EscalationPhase,
  IncidentListItem,
  IncidentOutcome,
  IncidentStatus,
  IncidentType,
  Role,
  TimelineEntry,
  TimelineKind,
} from "@ai-care/contracts";

export const STATUS_LABEL: Record<IncidentStatus, string> = {
  NOTIFYING_1ST: "1차 알림 중",
  NOTIFYING_2ND: "2차 알림 중",
  RECOVERY_PENDING: "회복 확인 대기",
  ESCALATED_119: "119(모의) 전환",
  RESOLVED: "조치 완료",
  DISMISSED: "오탐 종료",
};

export const TYPE_LABEL: Record<IncidentType, string> = { FALL: "낙상", HELP_REQUEST: "도움 요청", LYING_LONG: "장시간 누움" };

/** 다음 동작(`EscalationPhase`, 명세 01장 4-4) */
export const PHASE_LABEL: Record<EscalationPhase, string> = {
  READ: "확인",
  ACTION: "조치",
  RECHECK: "재확인",
  UNOBSERVED: "상태를 볼 수 없음",
  CALL_HOLD: "119 보류",
  RECOVERY_RENOTICE: "회복 재통보",
  CALL_RETRY: "119 접수 재시도",
  CAP_DEFERRED: "전체 상한으로 미룸",
  DISPATCH_CHECK: "출동 확인",
  CLOSE_CHECK: "닫은 뒤 확인",
  HELP_GRACE: "도움 요청 취소 유예",
};

/** 모의 119 접수 사유(명세 02 F-ADM-02 2번) */
export const TRIGGER_LABEL: Record<EmergencyCallTrigger, string> = {
  NO_RESPONSE: "무응답",
  PUSH_FAILED: "발송 실패",
  MANUAL: "담당자 요청",
  HELP_REQUEST: "도움 요청",
  UNOBSERVED: "상태를 볼 수 없음",
};

export const CALL_RESULT_LABEL: Record<EmergencyCallResult, string> = { PENDING: "접수 대기", ACCEPTED: "접수됨", FAILED: "접수 실패" };

export const ACTION_LABEL: Record<ActionType, string> = { FALSE_ALARM: "오탐", ON_SITE: "현장 대응", CALL_119: "119 신고", ESCALATE_CHAIN: "낙상 체인으로 전환" };

export const CLOSE_METHOD_LABEL: Record<CloseMethod, string> = {
  SCREEN_ONLY: "화면만 보고",
  PHONE: "전화",
  VISIT: "방문",
  SELF_CONFIRM: "본인 확인",
  CALL_119: "119",
  NEW_INCIDENT: "새 사건으로 이어짐",
};

/**
 * 사건 표(`AD-060`)의 "상태" 칸 글자. 새 사건으로 이어져 끝난 사건(`closeMethod`가 `NEW_INCIDENT`)은 조치로 끝난 것이 아니라서
 * "조치 완료" 대신 "새 사건으로 이어짐"을 씁니다. 담당자 앱 사건 목록(`apps/care-app/src/features/incidentList/view.ts`의 `statusText`)과 같은 글자입니다(이슈 1065).
 */
export function statusText(item: Pick<IncidentListItem, "status" | "closeMethod">): string {
  if (item.closeMethod === "NEW_INCIDENT") return CLOSE_METHOD_LABEL.NEW_INCIDENT;
  return STATUS_LABEL[item.status];
}

/** 사건 표의 "조치" 칸 글자. 조치 전이면 "조치 전". 새 사건으로 이어져 끝난 사건은 조치한 것이 아니라서 `null`(칸을 비움, 담당자 앱의 `actionText`와 같음). */
export function actionText(item: Pick<IncidentListItem, "action" | "closeMethod">): string | null {
  if (item.closeMethod === "NEW_INCIDENT") return null;
  return item.action ? ACTION_LABEL[item.action.actionType] : "조치 전";
}

export const OUTCOME_LABEL: Record<IncidentOutcome, string> = { REAL_FALL: "실제 낙상", FALSE_ALARM: "오탐", OTHER: "기타" };

export const ROLE_LABEL: Record<Role, string> = { CARE_WORKER: "생활지원사", SOCIAL_WORKER: "사회복지사", GUARDIAN: "보호자", ADMIN: "관리자", RECIPIENT: "돌봄 대상자" };

/** DLQ 처리 결과(`notifications.dlq_result`, 명세 07장 4-5) */
export const DLQ_RESULT_LABEL: Record<DlqResult, string> = {
  ADVANCED: "다음 단계로 넘김",
  ALREADY_ADVANCED: "이미 진행돼 넘기지 않음",
  STALE_HELD: "늦은 메시지라 넘기지 않음",
};

const RECHECK_LABEL: Record<string, string> = { DANGER_PERSISTS: "위험 지속", RECOVERED: "회복", UNKNOWN: "판정 불가" };

const TIMELINE_LABEL: Record<TimelineKind, string> = {
  DETECTED: "감지",
  LATE_RECORD: "늦게 온 기록",
  PUSH_SENT: "알림 발송",
  PUSH_DELIVERED: "알림 도착",
  PUSH_READ: "알림 열람",
  PUSH_FAILED: "알림 발송 실패",
  STEP_CHANGED: "단계 전환",
  RECHECK: "재확인 결과",
  UNOBSERVED: "상태를 볼 수 없음",
  CALL_HOLD: "119 보류",
  RECOVERED: "회복",
  RESUMED: "복구 뒤 이어 감",
  HELP_REQUESTED: "도움 요청",
  SELF_CHECK: "본인 확인",
  ESCALATED_119: "119(모의) 전환",
  CALL_ACCEPTED: "119(모의) 접수됨",
  CALL_FAILED: "119(모의) 접수 실패",
  ACTION: "조치",
  CONTACT_VIEW_EXTENDED: "조치 뒤 열람 연장",
  DISPATCH_CHECK: "출동 확인",
  CLOSE_CHECK: "닫은 뒤 확인",
  OUTCOME: "결과 분류",
  NOTE: "메모",
  CLOSED: "종료",
};

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const pick = <K extends string>(table: Record<K, string>, value: unknown): string | null => (typeof value === "string" && value in table ? table[value as K] : null);
const stepOf = (value: unknown): string | null => (value === 1 || value === 2 ? `${value}차` : null);

/** 알림 줄의 받는 쪽: 체인 단계가 있으면 "1차 담당자", 없으면 수신자의 역할 */
function pushTarget(detail: Record<string, unknown>): string {
  const step = stepOf(detail.step);
  if (step) return `${step} 담당자`;
  return pick(ROLE_LABEL, detail.receiverRole) ?? "수신자";
}

/**
 * 타임라인 한 줄의 제목과 덧붙이는 설명. 서버가 준 `detail`에서 아는 키만 한국어로 풀어 보이고, 모르는 키는 보이지 않습니다.
 * 사유 코드(`reason`)는 코드 그대로 보입니다(운영자가 로그와 맞춰 보는 값).
 */
export function describeTimeline(entry: TimelineEntry): { title: string; notes: string[] } {
  const d = entry.detail;
  const notes: string[] = [];
  const reason = text(d.reason);
  let title = TIMELINE_LABEL[entry.kind];
  switch (entry.kind) {
    case "DETECTED": {
      const type = pick(TYPE_LABEL, d.type);
      if (type) title = `${type} 감지`;
      const label = text(d.deviceLabel);
      if (label) notes.push(`카메라: ${label}`);
      break;
    }
    case "PUSH_SENT":
    case "PUSH_DELIVERED":
    case "PUSH_READ":
    case "PUSH_FAILED":
      title = `${pushTarget(d)} ${TIMELINE_LABEL[entry.kind]}`;
      break;
    case "STEP_CHANGED": {
      const from = stepOf(d.fromStep);
      const to = stepOf(d.toStep);
      if (from && to) notes.push(`${from} → ${to}`);
      const phase = pick(PHASE_LABEL, d.toPhase);
      if (phase) notes.push(`다음 동작: ${phase}`);
      break;
    }
    case "RECHECK": {
      const result = pick(RECHECK_LABEL, d.result);
      if (result) title = `재확인 결과: ${result}`;
      break;
    }
    case "CALL_HOLD":
    case "ESCALATED_119":
    case "CALL_ACCEPTED":
    case "CALL_FAILED": {
      const trigger = pick(TRIGGER_LABEL, d.trigger);
      if (trigger) notes.push(`사유: ${trigger}`);
      break;
    }
    case "ACTION": {
      const action = pick(ACTION_LABEL, d.actionType);
      if (action) title = `조치: ${action}`;
      const method = pick(CLOSE_METHOD_LABEL, d.closeMethod);
      if (method) notes.push(`종료 수단: ${method}`);
      break;
    }
    case "OUTCOME": {
      const outcome = pick(OUTCOME_LABEL, d.outcome);
      if (outcome) title = `결과 분류: ${outcome}`;
      break;
    }
    case "CLOSED": {
      const method = pick(CLOSE_METHOD_LABEL, d.closeMethod);
      if (method) notes.push(`종료 수단: ${method}`);
      break;
    }
    default:
      break;
  }
  if (reason) notes.push(`사유 코드: ${reason}`);
  return { title, notes };
}

/** 초까지 보이는 한국 시간 `12월 8일 14:32:41`. 체인의 단계 사이가 1분이라 분 단위로는 순서가 보이지 않습니다. 잘못된 값이면 `-`. */
export function formatKstSeconds(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "-";
  const p: Record<string, string> = {};
  for (const part of new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", hourCycle: "h23", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(date)) {
    p[part.type] = part.value;
  }
  return `${p.month}월 ${p.day}일 ${p.hour}:${p.minute}:${p.second}`;
}
