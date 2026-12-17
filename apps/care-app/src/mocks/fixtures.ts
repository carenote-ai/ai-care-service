// mock 계정과 자료. 실제 이름·전화번호·주소는 쓰지 않고 가린 이름("홍○○")과 `TEST-*` 계정 ID만 씁니다.
// #89 시드가 들어오면 서버 쪽 시드가 이 자리를 대신합니다.
import type { AgencyOption, DashboardItem, GuardianRecipientListItem, HomeSummary, Role, UserStatus } from "@ai-care/contracts";
import type { Me } from "../api/index.js";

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
