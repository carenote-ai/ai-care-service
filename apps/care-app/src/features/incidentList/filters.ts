// 사건 목록(ST-030)의 거르기: 상태·종류·기간·대상자(명세 03 F-INC-05, 05장 ST-030).
// 화면의 선택을 `GET /incidents` 쿼리로 바꿉니다. 서버가 거르는 일이라 앱은 받은 줄을 다시 거르지 않습니다.
import { IncidentStatus, type IncidentType } from "@ai-care/contracts";
import type { IncidentListQuery } from "../../api/index.js";
import { isActiveStatus } from "../emergency/order.js";

/** 상태 거르기. `ACTIVE`는 진행 중(긴급 창에 두는 상태, `isActiveStatus`), 나머지는 끝난 사건의 상태입니다. */
export type StatusFilter = "ALL" | "ACTIVE" | "RESOLVED" | "DISMISSED";
export type PeriodFilter = "ALL" | "TODAY" | "WEEK" | "MONTH";

export interface IncidentFilters {
  status: StatusFilter;
  type: IncidentType | "ALL";
  period: PeriodFilter;
  /** 거를 대상자. 없으면 배정된 모든 대상자 */
  recipientId: string | null;
}

export const DEFAULT_FILTERS: IncidentFilters = { status: "ALL", type: "ALL", period: "ALL", recipientId: null };

export const STATUS_FILTER_OPTIONS: ReadonlyArray<{ value: StatusFilter; label: string }> = [
  { value: "ALL", label: "전체" },
  { value: "ACTIVE", label: "진행 중" },
  { value: "RESOLVED", label: "조치 완료" },
  { value: "DISMISSED", label: "오탐 종료" },
];

export const TYPE_FILTER_OPTIONS: ReadonlyArray<{ value: IncidentType | "ALL"; label: string }> = [
  { value: "ALL", label: "전체" },
  { value: "FALL", label: "낙상 의심" },
  { value: "HELP_REQUEST", label: "도움 요청" },
  { value: "LYING_LONG", label: "누움 확인" },
];

export const PERIOD_FILTER_OPTIONS: ReadonlyArray<{ value: PeriodFilter; label: string }> = [
  { value: "ALL", label: "전체" },
  { value: "TODAY", label: "오늘" },
  { value: "WEEK", label: "최근 7일" },
  { value: "MONTH", label: "최근 30일" },
];

const PERIOD_DAYS: Record<Exclude<PeriodFilter, "ALL">, number> = { TODAY: 1, WEEK: 7, MONTH: 30 };
const KST_OFFSET_MS = 9 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;

/** 진행 중으로 거를 때 보내는 상태들. 긴급 창이 두는 상태와 같은 판단(`isActiveStatus`)에서 뽑습니다. */
const ACTIVE_STATUSES: readonly IncidentStatus[] = IncidentStatus.options.filter(isActiveStatus);

/** 한국 시간 기준 그 시각의 `YYYY-MM-DDTHH:mm:ss+09:00` (규약 5-4: 오프셋을 붙인 ISO 8601) */
export function toKstIso(ms: number): string {
  return `${new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 19)}+09:00`;
}

/** 한국 시간 그날 0시(밀리초) */
function startOfKstDay(ms: number): number {
  return Math.floor((ms + KST_OFFSET_MS) / DAY_MS) * DAY_MS - KST_OFFSET_MS;
}

/** 기간의 시작. "오늘"은 오늘 0시부터, "최근 7일"은 오늘을 포함한 7일(6일 전 0시)부터입니다. */
export function periodFrom(period: PeriodFilter, nowMs: number): string | undefined {
  if (period === "ALL") return undefined;
  return toKstIso(startOfKstDay(nowMs) - (PERIOD_DAYS[period] - 1) * DAY_MS);
}

/** 거르기 선택을 쿼리로. 기간은 요청을 보내는 때의 시각으로 잰다(`nowMs`). */
export function toListQuery(filters: IncidentFilters, nowMs: number): IncidentListQuery {
  const status = filters.status === "ALL" ? undefined : filters.status === "ACTIVE" ? ACTIVE_STATUSES : ([filters.status] as const);
  return {
    ...(status ? { status } : {}),
    ...(filters.type === "ALL" ? {} : { type: filters.type }),
    ...(periodFrom(filters.period, nowMs) ? { from: periodFrom(filters.period, nowMs) } : {}),
    ...(filters.recipientId ? { recipientId: filters.recipientId } : {}),
  };
}

/**
 * 주소의 `?status=`·`?type=`으로 처음 거르기를 정합니다. 대시보드(SW-010) 요약 줄의 "진행 중 사건"·"확인 요청"이
 * 사건 목록을 해당 거르기로 엽니다(명세 04 F-MON-01 4번, #161). 모르는 값은 무시하고 전체로 둡니다.
 */
export function filtersFromSearch(params: URLSearchParams): IncidentFilters {
  const status = STATUS_FILTER_OPTIONS.find((option) => option.value === params.get("status"))?.value;
  const type = TYPE_FILTER_OPTIONS.find((option) => option.value === params.get("type"))?.value;
  return { ...DEFAULT_FILTERS, ...(status ? { status } : {}), ...(type ? { type } : {}) };
}

/** 사건 목록을 거르기와 함께 여는 주소(`filtersFromSearch`가 읽는 모양) */
export function incidentListPath(base: string, filters: Partial<Pick<IncidentFilters, "status" | "type">>): string {
  const params = new URLSearchParams();
  if (filters.status && filters.status !== "ALL") params.set("status", filters.status);
  if (filters.type && filters.type !== "ALL") params.set("type", filters.type);
  const query = params.toString();
  return query ? `${base}?${query}` : base;
}

/** 선택한 거르기의 수(전체가 아닌 것). "거르기 (2)" 표시에 씁니다. */
export function activeFilterCount(filters: IncidentFilters): number {
  return (filters.status !== "ALL" ? 1 : 0) + (filters.type !== "ALL" ? 1 : 0) + (filters.period !== "ALL" ? 1 : 0) + (filters.recipientId ? 1 : 0);
}

/** 거르기가 바뀌면 다른 목록이므로 쿼리 키에 넣습니다. */
export function filtersKey(filters: IncidentFilters): readonly string[] {
  return [filters.status, filters.type, filters.period, filters.recipientId ?? ""];
}
