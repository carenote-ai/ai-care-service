import type { CloseMethod, EmergencyCallTrigger, NotificationType } from "@ai-care/contracts";
import { kstTimeLabel } from "./kst.js";

// 사건 알림의 고정 문구 (명세 03 F-ESC-01 표). LLM을 쓰지 않습니다.
// 이 문구는 `notifications.title`·`body`(07장 4-5 "템플릿으로 만든 문구")에만 저장하고, 푸시·로그·SQS 메시지에는 싣지 않습니다.
// 푸시에는 대상 ID만 싣고, 앱이 로그인 상태에서 서버에 물어 보여 줍니다(부록 B 162번, 보안 SR-17).
// 표의 13종과 표에 문구가 없던 둘(119 보류, 누움 확인), 재확인 위험 지속(#343), 사건 종료(#134)를 모두 둡니다(#102). 알림을 만드는 쪽(#100·#103·#104·#105·#108·#109·#176)이
// 이 파일의 `renderIncidentNotification`으로 문구를 만들어 `requestIncidentNotification`에 넘깁니다. 건강정보는 어떤 문구에도 넣지 않습니다.

export interface IncidentNotificationContext {
  /** 대상자 성명 */
  recipientName: string;
  /** 감지한 카메라의 표시 이름(예: "안방"). `{카메라 위치}`가 있는 문구에만 필요합니다. */
  cameraLabel?: string;
  /** 문구의 {시각}·{감지 시각}. 서버 시각 기준. 시각이 있는 문구에만 필요합니다. */
  at?: Date;
  /** `LYING_CHECK`의 {장소} (감지한 카메라가 있는 곳) */
  placeLabel?: string;
  /** `LYING_CHECK`의 {n}분째 */
  lyingMinutes?: number;
  /** `UNOBSERVED`의 "N분 안에". 설정 `alert.unobserved_action_sec`의 값 */
  unobservedActionSec?: number;
  /** `HOLD_119`의 "N분 안에". 설정 `alert.call_hold_wait_min`의 값 */
  holdWaitMin?: number;
  /** `INCIDENT_CLOSED`의 끝낸 사람(사용자 성명) */
  closerName?: string;
  /** `INCIDENT_CLOSED`의 수단 */
  closeMethod?: CloseMethod;
  /** `ESCALATED_119`의 접수 사유. 없으면 무응답 문구를 씁니다(#1095). */
  callTrigger?: EmergencyCallTrigger;
}

/** "119 신고됨(모의)" 본문의 접수 사유별 문구(#1095). 제목은 사유와 상관없이 같습니다. */
export const ESCALATED_119_BODY: Record<EmergencyCallTrigger, string> = {
  NO_RESPONSE: "담당자 응답이 없어 119에 자동 신고했습니다.",
  PUSH_FAILED: "알림이 담당자에게 닿지 않아 119에 자동 신고했습니다.",
  HELP_REQUEST: "대상자가 도움 요청 버튼을 눌러 119에 신고했습니다.",
  UNOBSERVED: "대상자 상태를 볼 수 없어 119에 자동 신고했습니다.",
  MANUAL: "담당자가 119에 신고했습니다.",
};

/** 종료 수단의 표시 이름. 앱의 사건 화면(`care-app` `CLOSE_METHOD_LABEL`)과 같은 말을 씁니다. */
export const CLOSE_METHOD_LABEL: Record<CloseMethod, string> = {
  SCREEN_ONLY: "화면만 보고",
  PHONE: "전화",
  VISIT: "방문",
  SELF_CONFIRM: "본인 확인",
  CALL_119: "119 신고",
  NEW_INCIDENT: "새 사건으로 이어짐",
};

/** 문구에 꼭 필요한 값이 빠졌으면 던집니다. 빈 칸이 그대로 나간 알림은 사람이 알아볼 수 없기 때문입니다. */
function need<T>(value: T | undefined, name: string): T {
  if (value === undefined) {
    throw new Error(`알림 문구에 필요한 값이 없습니다: ${name}`);
  }
  return value;
}

const time = (c: IncidentNotificationContext) => kstTimeLabel(need(c.at, "at"));

/** 60초 단위면 "N분", 아니면 "N초". 설정이 바뀌어도 문구가 맞게 나옵니다. */
function durationLabel(sec: number): string {
  return sec % 60 === 0 ? `${sec / 60}분` : `${sec}초`;
}

const title = (label: string) => (c: IncidentNotificationContext) => `[${label}] ${c.recipientName} 님`;

export const INCIDENT_NOTIFICATION_TEMPLATES = {
  /** 담당자 (낙상). 1차 */
  STEP_FALL: {
    title: title("낙상 의심"),
    body: (c: IncidentNotificationContext) => `${need(c.cameraLabel, "cameraLabel")} · ${time(c)} 감지. 지금 확인해 주세요.`,
  },
  /** 담당자 (도움 요청, 1차만) */
  STEP_HELP_REQUEST: {
    title: title("도움 요청"),
    body: (c: IncidentNotificationContext) => `${time(c)}에 도움을 요청해 119에 신고합니다. 상황을 확인해 주세요.`,
  },
  /** 보호자 */
  GUARDIAN_FALL: {
    title: title("확인 필요"),
    body: (c: IncidentNotificationContext) => `${time(c)}에 낙상이 의심됩니다. 담당자에게 알렸습니다. 응급 시 직접 119에 신고하세요.`,
  },
  /** 보호자 (도움 요청 사건). "낙상이 의심됩니다" 대신 도움 요청 문구를 씁니다. 명세에 `[제안]`으로만 있는 문구입니다. */
  GUARDIAN_HELP_REQUEST: {
    title: title("확인 필요"),
    body: (c: IncidentNotificationContext) => `${time(c)}에 도움 요청 버튼을 눌렀습니다. 119에 신고합니다.`,
  },
  /** 2차 담당자 */
  STEP_SECOND: {
    title: title("낙상 의심·2차"),
    body: () => "1차 담당자가 조치하지 않았습니다. 지금 확인해 주세요.",
  },
  /** 1·2차 동시 (상태를 볼 수 없음) */
  UNOBSERVED: {
    title: title("상태 확인 불가"),
    body: (c: IncidentNotificationContext) =>
      `낙상 뒤 카메라에 모습이 잡히지 않습니다. ${durationLabel(need(c.unobservedActionSec, "unobservedActionSec"))} 안에 조치가 없으면 119에 신고합니다.`,
  },
  /** 회복 통보 */
  RECOVERED: {
    title: title("움직임 확인"),
    body: () => "정상 움직임이 확인되었습니다. 확인하고 끝내 주세요.",
  },
  /** 늦게 도착한 기록. {감지 시각}은 `at`에 넣습니다. */
  LATE_RECORD: {
    title: title("늦게 도착한 낙상 기록"),
    body: (c: IncidentNotificationContext) => `${time(c)}의 낙상 기록이 늦게 도착했습니다. 지금 상태를 확인하고 있습니다.`,
  },
  /** 보호자 (담당자 무응답) */
  GUARDIAN_NO_RESPONSE: {
    title: title("확인 필요"),
    body: () => "담당자가 응답하지 않습니다. 직접 확인하거나 119에 신고해 주세요.",
  },
  /** 119 전환. 본문은 접수 사유별로 나눕니다(명세 03 F-ESC-01 표, 부록 B 372번, 12/22 사용자 결정). */
  ESCALATED_119: {
    title: title("119 신고됨(모의)"),
    body: (c: IncidentNotificationContext) => ESCALATED_119_BODY[c.callTrigger ?? "NO_RESPONSE"],
  },
  /** 119 접수 실패 */
  CALL_FAILED: {
    title: title("119 접수 안 됨"),
    body: () => "119 신고가 접수되지 않았습니다. 직접 119에 전화해 주세요.",
  },
  /** 닫은 뒤 확인 */
  CLOSE_CHECK: {
    title: title("다시 확인 필요"),
    body: () => "오탐으로 닫힌 뒤에도 일어나지 않았습니다. 확인해 주세요.",
  },
  /** 출동 확인 */
  DISPATCH_CHECK: {
    title: title("도착 확인"),
    body: () => "도착하셨나요?",
  },
  /**
   * 출동 확인 끝 재확인에서 대상자가 화면에 보이지 않음(F-INC-11 4번). 119를 보내지 않고 2차에게 알립니다.
   * 명세 표에 문구가 없던 줄로, #135의 [제안]입니다.
   */
  DISPATCH_UNSEEN: {
    title: title("출동 확인 필요"),
    body: () => "출동한 담당자의 도착 답이 없고 화면에서도 보이지 않습니다. 확인해 주세요.",
  },
  /** 본인 확인 (대상자 폰). 성명을 넣지 않습니다. */
  SELF_CHECK: {
    title: () => "넘어지셨나요?",
    body: () => '괜찮으시면 "괜찮아요"를 눌러 주세요.',
  },
  /** 1·2차 동시 (119 보류). 명세 표에 문구가 없던 줄로, 풀스택 결정 2026-12-05(G-59)의 문구입니다. */
  HOLD_119: {
    title: title("119 신고 보류"),
    body: (c: IncidentNotificationContext) =>
      `자동 신고를 보류했습니다. ${need(c.holdWaitMin, "holdWaitMin")}분 안에 조치가 없으면 다시 확인한 뒤 119에 신고합니다. 지금 확인해 주세요.`,
  },
  /**
   * 1·2차 동시 (재확인 위험 지속, 자동 신고 조건 아님). 명세 03 F-ESC-01 표, 부록 B 277번(#343).
   * 119 보류가 아니라 119를 보내지 않으므로 `HOLD_119` 문구를 쓰지 않습니다. 성명·주소·점수를 넣지 않는 고정 문구입니다.
   * 중복 확인은 문구가 아니라 사건 이력(`recheck-handlers.ts`의 `notEligibleAlertUserIds`)으로 하므로 문구를 고쳐도 같은 사건에 다시 가지 않습니다.
   */
  DANGER_NOT_ELIGIBLE: {
    title: () => "[위험 지속] 확인 필요",
    body: () => "다시 확인했지만 위험한 상태가 이어집니다. 자동 신고 조건이 아니어서 119에 신고하지 않았습니다. 지금 확인하고, 필요하면 직접 119에 신고해 주세요.",
  },
  /**
   * 누움 확인 요청(`LYING_CHECK`). 본문은 풀스택 결정 2026-12-05(G-73)입니다. 제목은 명세에 없어 다른 문구와 같은 모양으로 둔 `[제안]`입니다.
   * 보내는 쪽은 `P1` #176입니다.
   */
  LYING_CHECK: {
    title: title("누움 확인"),
    body: (c: IncidentNotificationContext) => `${need(c.placeLabel, "placeLabel")}에서 ${need(c.lyingMinutes, "lyingMinutes")}분째 누워 계십니다. 확인해 주세요`,
  },
  /**
   * 사건 종료(F-INC-07 4번). 일반 채널 알림의 앱 안 문구로, 푸시에는 싣지 않습니다(푸시는 일반 채널 고정 문구).
   * 본문은 명세의 `[제안]` 문구이고, 끝낸 사람과 수단은 `[확정]`입니다(회의1202 3번). 제목은 다른 문구와 같은 모양으로 둔 `[제안]`입니다.
   */
  INCIDENT_CLOSED: {
    title: title("사건 종료"),
    body: (c: IncidentNotificationContext) =>
      `${c.recipientName} 님 사건이 종료되었습니다. 끝낸 사람: ${need(c.closerName, "closerName")}, 수단: ${CLOSE_METHOD_LABEL[need(c.closeMethod, "closeMethod")]}`,
  },
} as const;

export type IncidentNotificationTemplate = keyof typeof INCIDENT_NOTIFICATION_TEMPLATES;

/**
 * 문구마다 만들 알림의 종류(`NotificationType`). 같은 문구를 다른 종류로 만들면 앱이 열 화면이 어긋나므로(명세 5장 12) 여기에서 한 번만 정합니다.
 * 채널(긴급·일반)과 받는 사람은 명세 5장 12의 표를 따르며, 이 표에 없는 값(`step`·`target`)은 부르는 쪽이 정합니다.
 */
export const INCIDENT_NOTIFICATION_TYPES = {
  STEP_FALL: "INCIDENT_STEP",
  STEP_HELP_REQUEST: "INCIDENT_STEP",
  GUARDIAN_FALL: "INCIDENT_GUARDIAN",
  GUARDIAN_HELP_REQUEST: "INCIDENT_GUARDIAN",
  STEP_SECOND: "INCIDENT_STEP",
  UNOBSERVED: "INCIDENT_UNOBSERVED",
  RECOVERED: "INCIDENT_RECOVERED",
  LATE_RECORD: "INCIDENT_LATE_RECORD",
  GUARDIAN_NO_RESPONSE: "INCIDENT_NO_RESPONSE",
  ESCALATED_119: "INCIDENT_ESCALATED_119",
  CALL_FAILED: "EMERGENCY_CALL_FAILED",
  CLOSE_CHECK: "INCIDENT_CLOSE_CHECK",
  DISPATCH_CHECK: "DISPATCH_CHECK",
  DISPATCH_UNSEEN: "DISPATCH_CHECK",
  SELF_CHECK: "SELF_CHECK",
  HOLD_119: "INCIDENT_STEP",
  DANGER_NOT_ELIGIBLE: "INCIDENT_STEP",
  LYING_CHECK: "LYING_CHECK",
  INCIDENT_CLOSED: "INCIDENT_CLOSED",
} as const satisfies Record<IncidentNotificationTemplate, NotificationType>;

export function renderIncidentNotification(
  template: IncidentNotificationTemplate,
  context: IncidentNotificationContext,
): { title: string; body: string } {
  const t = INCIDENT_NOTIFICATION_TEMPLATES[template];
  return { title: t.title(context), body: t.body(context) };
}
