// 사회복지사 대시보드(SW-010)의 거르기와 순서 (명세 04 F-MON-01, 05장 SW-010).
// 상태 색(`level`)은 서버가 계산한 값을 그대로 쓰고, 앱은 이름 검색·상태 거르기·순서만 정합니다.
import type { DashboardItem, DashboardLevel } from "@ai-care/contracts";

/** 상태 거르기. `DEVICE_OFFLINE`은 요약 줄의 "끊긴 기기"를 누르면 고르는 기기 끊김 거르기입니다(F-MON-01 4번). */
export type DashboardFilter = "ALL" | DashboardLevel | "DEVICE_OFFLINE";

export const DASHBOARD_FILTER_OPTIONS: ReadonlyArray<{ value: DashboardFilter; label: string }> = [
  { value: "ALL", label: "전체" },
  { value: "DANGER", label: "위험" },
  { value: "CAUTION", label: "주의" },
  { value: "NORMAL", label: "정상" },
  { value: "DEVICE_OFFLINE", label: "기기 끊김" },
];

/** 위험 → 주의 → 정상 (F-MON-01 상태 규칙 표의 정렬) */
const LEVEL_RANK: Record<DashboardLevel, number> = { DANGER: 0, CAUTION: 1, NORMAL: 2 };

const collator = new Intl.Collator("ko");

/** 이름 검색: 앞뒤 공백을 빼고 이름 일부가 들어 있으면 맞습니다. 빈 검색어는 모두 맞습니다. */
export function matchesName(item: Pick<DashboardItem, "name">, query: string): boolean {
  const needle = query.trim();
  return needle === "" || item.name.includes(needle);
}

export function matchesFilter(item: DashboardItem, filter: DashboardFilter): boolean {
  if (filter === "ALL") return true;
  if (filter === "DEVICE_OFFLINE") return item.devices.offline > 0;
  return item.level === filter;
}

/**
 * 카드 순서: 위험 → 주의 → 정상, 같은 상태 안에서는 이름순입니다(정상은 이름순, 명세 표).
 * 사건이 생겨 서버가 위험으로 바꾸면 이 순서로 맨 위에 올라옵니다.
 */
export function sortDashboard(items: readonly DashboardItem[]): DashboardItem[] {
  return [...items].sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level] || collator.compare(a.name, b.name) || a.id.localeCompare(b.id));
}

/** 검색·거르기를 한 뒤 정렬한 카드 목록 */
export function visibleCards(items: readonly DashboardItem[], options: { query: string; filter: DashboardFilter }): DashboardItem[] {
  return sortDashboard(items.filter((item) => matchesName(item, options.query) && matchesFilter(item, options.filter)));
}
