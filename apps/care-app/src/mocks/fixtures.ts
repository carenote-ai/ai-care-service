// mock 계정과 자료. 실제 이름·전화번호·주소는 쓰지 않고 가린 이름("홍○○")과 `TEST-*` 계정 ID만 씁니다.
// #89 시드가 들어오면 서버 쪽 시드가 이 자리를 대신합니다.
import type { AgencyOption, DashboardItem, GuardianRecipientListItem, HomeSummary, NotificationInboxItem, Role, UserStatus } from "@ai-care/contracts";
import type { Me } from "../api/index.js";

/** 임시 비밀번호 계정(`mustChangePassword`)의 임시 비밀번호. 비밀번호 변경 mock이 지금 비밀번호 확인에 씁니다(다른 계정은 비밀번호를 저장하지 않음). */
export const MOCK_TEMP_PASSWORD = "Temp12345";

export interface MockAccount {
  loginId: string;
  /** 로그인 시 서버가 거부하는 경우 (care-app의 관리자, 정지) */
  reject?: "ADMIN" | "SUSPENDED" | "LOCKED";
  mustChangePassword?: boolean;
  me: Me;
}

let accountSeq = 1;

/** 가입 화면의 소속 기관 목록(`GET /agencies` 인증 없는 호출). 가상 기관입니다. */
export const MOCK_AGENCIES: readonly AgencyOption[] = [
  { id: "40000000-0000-4000-8000-000000000001", name: "시범 기관" },
  { id: "40000000-0000-4000-8000-000000000002", name: "시범 기관 2" },
];

function account(
  loginId: string,
  role: Role,
  status: UserStatus,
  name: string,
  extra: Partial<Pick<MockAccount, "reject" | "mustChangePassword">> & { hasAlertAssignment?: boolean; rejectedReason?: string } = {},
): MockAccount {
  const { hasAlertAssignment = false, rejectedReason = null, ...rest } = extra;
  return {
    loginId,
    ...rest,
    me: {
      id: `00000000-0000-4000-8000-${String(accountSeq++).padStart(12, "0")}`,
      name,
      role,
      status,
      agencyName: MOCK_AGENCIES[0]!.name,
      hasAlertAssignment,
      rejectedReason: status === "REJECTED" ? rejectedReason : null,
    },
  };
}

/** 로그인 ID → 계정. 비밀번호는 검사하지 않고 빈 값만 거부합니다(mock이라 비밀값을 두지 않음). */
export const MOCK_ACCOUNTS: readonly MockAccount[] = [
  account("TEST-S01", "CARE_WORKER", "ACTIVE", "김○○", { hasAlertAssignment: true }),
  account("TEST-S02", "CARE_WORKER", "ACTIVE", "이○○"),
  account("TEST-W01", "SOCIAL_WORKER", "ACTIVE", "박○○", { hasAlertAssignment: true }),
  account("TEST-G01", "GUARDIAN", "ACTIVE", "최○○"),
  account("TEST-A01", "ADMIN", "ACTIVE", "관리자", { reject: "ADMIN" }),
  account("TEST-X01", "CARE_WORKER", "SUSPENDED", "정○○", { reject: "SUSPENDED" }),
  account("TEST-P01", "CARE_WORKER", "PENDING", "강○○"),
  account("TEST-R01", "CARE_WORKER", "REJECTED", "조○○", { rejectedReason: "소속 기관을 확인할 수 없습니다." }),
  account("TEST-M01", "CARE_WORKER", "ACTIVE", "윤○○", { mustChangePassword: true }),
  account("TEST-L01", "CARE_WORKER", "ACTIVE", "장○○", { reject: "LOCKED" }),
];

/** 잠금 응답의 남은 시간(`retryAfterSec`)으로 mock이 돌려주는 값. 서버의 `auth.login_lock_min`과 상관없는 시연용입니다. */
export const MOCK_LOCK_RETRY_AFTER_SEC = 120;

export const MOCK_HOME_SUMMARY: HomeSummary = {
  activeIncidents: 0,
  supplementRequests: 1,
  pendingExtractions: 2,
  pendingReports: 0,
  unreadNotifications: 3,
  isPushReachable: true,
};

/** 알림함(`CM-050`) 시연 자료의 ID. `0x`는 알림, 나머지는 눌렀을 때 열 대상입니다. 가상 값입니다. */
const inboxId = (n: number) => `32000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const MOCK_INBOX_TARGETS = {
  incident: "33000000-0000-4000-8000-000000000001",
  report: "34000000-0000-4000-8000-000000000001",
  visitLog: "35000000-0000-4000-8000-000000000001",
  recipient: "36000000-0000-4000-8000-000000000001",
} as const;

function inboxItem(n: number, minutesAgo: number, fields: Pick<NotificationInboxItem, "type" | "channel" | "title" | "body"> & Partial<NotificationInboxItem>): NotificationInboxItem {
  return {
    id: inboxId(n),
    step: null,
    incidentId: null,
    reportId: null,
    visitLogId: null,
    recipientId: null,
    createdAt: new Date(Date.UTC(2026, 11, 18, 3, 0, 0) - minutesAgo * 60_000).toISOString(),
    isRead: false,
    ...fields,
  };
}

/**
 * 역할별 알림함 시연 자료(최신순). 읽지 않은 것은 `MOCK_HOME_SUMMARY.unreadNotifications`와 같은 3건입니다.
 * 문구는 서버 템플릿처럼 가린 이름만 씁니다.
 */
export function mockInbox(role: Role): NotificationInboxItem[] {
  const t = MOCK_INBOX_TARGETS;
  switch (role) {
    case "CARE_WORKER":
      return [
        inboxItem(1, 5, { type: "INCIDENT_STEP", channel: "EMERGENCY", step: 1, incidentId: t.incident, recipientId: t.recipient, title: "[낙상 의심] 홍○○ 님", body: "안방 · 12:55 감지. 지금 확인해 주세요." }),
        inboxItem(2, 90, { type: "REPORT_REJECTED", channel: "GENERAL", reportId: t.report, recipientId: t.recipient, title: "보고서 보완 요청", body: "홍○○ 님 보고서에 보완이 필요합니다." }),
        inboxItem(3, 200, { type: "DOCUMENT_EXTRACTED", channel: "GENERAL", title: "문서 추출 완료", body: "올리신 문서의 내용을 확인해 주세요." }),
        inboxItem(4, 1500, { type: "DEVICE_OFFLINE", channel: "GENERAL", recipientId: t.recipient, title: "기기 연결 끊김", body: "홍○○ 님 안방 카메라 연결이 끊겼습니다.", isRead: true }),
      ];
    case "SOCIAL_WORKER":
      return [
        inboxItem(11, 30, { type: "REPORT_PENDING", channel: "GENERAL", reportId: t.report, recipientId: t.recipient, title: "검토할 보고서", body: "검토를 기다리는 보고서가 있습니다." }),
        inboxItem(12, 120, { type: "VISIT_FLAG", channel: "GENERAL", visitLogId: t.visitLog, recipientId: t.recipient, title: "확인할 안부확인", body: "홍○○ 님 안부확인에 확인할 표시가 있습니다." }),
        inboxItem(13, 240, { type: "INCIDENT_STEP", channel: "EMERGENCY", step: 2, incidentId: t.incident, recipientId: t.recipient, title: "[낙상 의심] 홍○○ 님", body: "안방 · 11:00 감지. 지금 확인해 주세요." }),
        inboxItem(14, 2000, { type: "INCIDENT_CLOSED", channel: "GENERAL", incidentId: t.incident, recipientId: t.recipient, title: "사건 종료", body: "홍○○ 님 사건이 끝났습니다.", isRead: true }),
      ];
    case "GUARDIAN":
      return [
        inboxItem(21, 10, { type: "INCIDENT_GUARDIAN", channel: "EMERGENCY", incidentId: t.incident, recipientId: t.recipient, title: "[확인 필요] 홍○○ 님", body: "12:50에 낙상이 의심됩니다. 담당자에게 알렸습니다." }),
        inboxItem(22, 300, { type: "REPORT_DELIVERED", channel: "GENERAL", reportId: t.report, recipientId: t.recipient, title: "보고서 도착", body: "홍○○ 님의 보고서가 도착했습니다." }),
        inboxItem(23, 600, { type: "INCIDENT_NO_RESPONSE", channel: "EMERGENCY", incidentId: t.incident, recipientId: t.recipient, title: "[응답 없음] 홍○○ 님", body: "담당자 응답이 없어 다음 단계로 넘어갔습니다." }),
        inboxItem(24, 3000, { type: "INCIDENT_CLOSED", channel: "GENERAL", incidentId: t.incident, recipientId: t.recipient, title: "사건 종료", body: "홍○○ 님 사건이 끝났습니다.", isRead: true }),
      ];
    default:
      return [];
  }
}

/** 보호자(`TEST-G01`)에게 연결된 어르신 한 명(보호자 범위 `GET /recipients`). 진행 중 사건은 mock 서버가 사건 목록에서 채웁니다. */
export function mockGuardianRecipients(): GuardianRecipientListItem[] {
  return [
    {
      id: "10000000-0000-4000-8000-000000000001",
      name: "홍○○",
      phone: "010-0000-0000",
      condition: "NORMAL",
      activeIncident: null,
      lastReportDeliveredAt: null,
      agency: { name: "시범 기관", phone: "02-000-0000" },
    },
  ];
}

/** 가린 이름의 대상자 셋. `lastMotionAt`은 mock이 부를 때 정합니다. */
export function mockDashboard(now: Date): DashboardItem[] {
  const recent = now.toISOString();
  const devices = { total: 1, offline: 0, tooDark: 0 };
  return [
    {
      id: "10000000-0000-4000-8000-000000000001",
      name: "홍○○",
      level: "NORMAL",
      badges: [],
      lastMotionAt: recent,
      hasVisitLogToday: true,
      devices,
      activeIncident: null,
    },
    {
      id: "10000000-0000-4000-8000-000000000002",
      name: "김○○",
      level: "CAUTION",
      badges: ["VISIT_FLAG"],
      lastMotionAt: recent,
      hasVisitLogToday: false,
      devices,
      activeIncident: null,
    },
    {
      id: "10000000-0000-4000-8000-000000000003",
      name: "이○○",
      // 기기가 끊겨 있으면 주의입니다(서버 규칙 F-MON-01, #161).
      level: "CAUTION",
      badges: ["DEVICE_OFFLINE"],
      lastMotionAt: null,
      hasVisitLogToday: false,
      devices: { total: 1, offline: 1, tooDark: 0 },
      activeIncident: null,
    },
  ];
}
