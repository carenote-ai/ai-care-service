// 역할별 하단 탭(모바일)·왼쪽 메뉴(PC) (명세 05장 1, 부록 B 64번).
// `P1` 화면(알림함 `CM-050`, 통계 `SW-040`)의 메뉴는 그 화면을 만들기 전까지 숨깁니다. 켜는 것은 #180(알림함)·#190(통계)입니다.
import type { Role } from "@ai-care/contracts";
import type { IconName } from "@ai-care/ui";
import { ROUTES } from "../routes.js";

export interface MenuEntry {
  screenId: string;
  label: string;
  icon: IconName;
  path: string;
  /** `false`면 메뉴에 보이지 않습니다. */
  enabled: boolean;
}

const INCIDENTS: MenuEntry = { screenId: "ST-030", label: "사건", icon: "urgent-danger", path: ROUTES.incidents, enabled: true };
const NOTIFICATIONS: MenuEntry = { screenId: "CM-050", label: "알림", icon: "tooltip", path: ROUTES.notifications, enabled: false }; // #180이 켬
const MY_INFO: MenuEntry = { screenId: "CM-060", label: "내 정보", icon: "my", path: ROUTES.myInfo, enabled: true };

const MENUS: Partial<Record<Role, readonly MenuEntry[]>> = {
  CARE_WORKER: [
    { screenId: "CW-010", label: "홈", icon: "bread-home", path: ROUTES.careWorkerHome, enabled: true },
    { screenId: "CW-040", label: "안부확인", icon: "calendar", path: ROUTES.visitLogs, enabled: true },
    INCIDENTS,
    NOTIFICATIONS,
    MY_INFO,
  ],
  // 사회복지사는 메뉴가 6개라 모바일에서는 통계(SW-040)를 "내 정보" 안에 두고 하단 탭을 5개로 합니다.
  SOCIAL_WORKER: [
    { screenId: "SW-010", label: "대시보드", icon: "bread-home", path: ROUTES.socialWorkerHome, enabled: true },
    { screenId: "SW-020", label: "보고서", icon: "file", path: ROUTES.socialWorkerReports, enabled: true },
    INCIDENTS,
    NOTIFICATIONS,
    MY_INFO,
  ],
  GUARDIAN: [
    { screenId: "GD-010", label: "홈", icon: "bread-home", path: ROUTES.guardianHome, enabled: true },
    { screenId: "GD-030", label: "보고서", icon: "file", path: ROUTES.guardianReports, enabled: true },
    NOTIFICATIONS,
    MY_INFO,
  ],
};

/** 통계(`SW-040`)는 사회복지사의 "내 정보" 안 항목입니다. 만들기 전까지 숨깁니다(#190이 켬). */
export const SOCIAL_WORKER_STATS_ENABLED = false;

/** 그 역할의 보이는 메뉴. 메뉴가 없는 역할은 빈 목록. */
export function menuFor(role: Role): MenuEntry[] {
  return (MENUS[role] ?? []).filter((entry) => entry.enabled);
}
