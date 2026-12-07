import { kstTimeLabel } from "./kst.js";

// 사건 알림의 고정 문구 (명세 03 F-ESC-01 표). LLM을 쓰지 않습니다.
// 이 문구는 `notifications.title`·`body`(07장 4-5 "템플릿으로 만든 문구")에만 저장하고, 푸시·로그·SQS 메시지에는 싣지 않습니다.
// 푸시에는 대상 ID만 싣고, 앱이 로그인 상태에서 서버에 물어 보여 줍니다(부록 B 162번, 보안 SR-17).
// 여기에는 사건 생성(#100)이 만드는 세 가지만 있습니다. 나머지 종류와 조회 API는 #102가 이 파일에 더합니다.

export interface IncidentNotificationContext {
  /** 대상자 성명 */
  recipientName: string;
  /** 감지한 카메라의 표시 이름(예: "안방") */
  cameraLabel: string;
  /** 문구의 {시각}. 서버 시각 기준 */
  at: Date;
}

export const INCIDENT_NOTIFICATION_TEMPLATES = {
  /** 담당자 (낙상) */
  STEP_FALL: {
    title: (c: IncidentNotificationContext) => `[낙상 의심] ${c.recipientName} 님`,
    body: (c: IncidentNotificationContext) => `${c.cameraLabel} · ${kstTimeLabel(c.at)} 감지. 지금 확인해 주세요.`,
  },
  /** 보호자 */
  GUARDIAN_FALL: {
    title: (c: IncidentNotificationContext) => `[확인 필요] ${c.recipientName} 님`,
    body: (c: IncidentNotificationContext) =>
      `${kstTimeLabel(c.at)}에 낙상이 의심됩니다. 담당자에게 알렸습니다. 응급 시 직접 119에 신고하세요.`,
  },
  /** 늦게 도착한 기록. {감지 시각}은 `at`에 넣습니다. */
  LATE_RECORD: {
    title: (c: IncidentNotificationContext) => `[늦게 도착한 낙상 기록] ${c.recipientName} 님`,
    body: (c: IncidentNotificationContext) =>
      `${kstTimeLabel(c.at)}의 낙상 기록이 늦게 도착했습니다. 지금 상태를 확인하고 있습니다.`,
  },
} as const;

export type IncidentNotificationTemplate = keyof typeof INCIDENT_NOTIFICATION_TEMPLATES;

export function renderIncidentNotification(
  template: IncidentNotificationTemplate,
  context: IncidentNotificationContext,
): { title: string; body: string } {
  const t = INCIDENT_NOTIFICATION_TEMPLATES[template];
  return { title: t.title(context), body: t.body(context) };
}
