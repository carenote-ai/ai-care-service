// 안부확인 목록(CW-040)의 거르기: 상태·입력 경로·기간·대상자(명세 04 F-VLOG-08, 05장 CW-040).
// 화면의 선택을 `GET /visit-logs` 쿼리로 바꿉니다. 서버가 거르는 일이라 앱은 받은 줄을 다시 거르지 않습니다.
import type { VisitLogListQueryInput } from "@ai-care/contracts";
import { todayKst } from "../visitLog/form.js";

/** 상태 거르기. "전체"는 취소됨을 뺀 모든 기록입니다(취소됨은 고를 때만 보임, `[제안]`). */
export type StatusFilter = "ALL" | "DRAFT" | "CONFIRMED" | "CANCELLED";
export type SourceFilter = "ALL" | "FORM" | "PDF";
export type PeriodFilter = "ALL" | "TODAY" | "WEEK" | "MONTH";

export interface VisitLogFilters {
  status: StatusFilter;
  source: SourceFilter;
  period: PeriodFilter;
  /** 거를 대상자. 없으면 배정된 모든 대상자 */
  recipientId: string | null;
}

export const DEFAULT_FILTERS: VisitLogFilters = { status: "ALL", source: "ALL", period: "ALL", recipientId: null };

export const STATUS_FILTER_OPTIONS: ReadonlyArray<{ value: StatusFilter; label: string }> = [
  { value: "ALL", label: "전체" },
  { value: "DRAFT", label: "확인 전" },
  { value: "CONFIRMED", label: "확정" },
  { value: "CANCELLED", label: "취소됨" },
];

export const SOURCE_FILTER_OPTIONS: ReadonlyArray<{ value: SourceFilter; label: string }> = [
  { value: "ALL", label: "전체" },
  { value: "FORM", label: "폼 입력" },
  { value: "PDF", label: "PDF" },
];

export const PERIOD_FILTER_OPTIONS: ReadonlyArray<{ value: PeriodFilter; label: string }> = [
  { value: "ALL", label: "전체" },
  { value: "TODAY", label: "오늘" },
  { value: "WEEK", label: "최근 7일" },
  { value: "MONTH", label: "최근 30일" },
];

const PERIOD_DAYS: Record<Exclude<PeriodFilter, "ALL">, number> = { TODAY: 1, WEEK: 7, MONTH: 30 };

/** 한국 날짜 `YYYY-MM-DD`에서 `days`일 뺀 날짜 */
function minusDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
}

/** 기간의 시작일(방문일 기준). "오늘"은 오늘부터, "최근 7일"은 오늘을 포함한 7일(6일 전)부터입니다. */
export function periodFrom(period: PeriodFilter, now: Date): string | undefined {
  if (period === "ALL") return undefined;
  return minusDays(todayKst(now), PERIOD_DAYS[period] - 1);
}

/** 거르기 선택을 쿼리로. 기간은 요청을 보내는 때의 시각으로 잰다(`now`). */
export function toListQuery(filters: VisitLogFilters, now: Date): VisitLogListQueryInput {
  const from = periodFrom(filters.period, now);
  return {
    ...(filters.status === "ALL" ? {} : { status: filters.status }),
    ...(filters.source === "ALL" ? {} : { source: filters.source }),
    ...(from ? { from } : {}),
    ...(filters.recipientId ? { recipientId: filters.recipientId } : {}),
  };
}

/** 선택한 거르기의 수(전체가 아닌 것) */
export function activeFilterCount(filters: VisitLogFilters): number {
  return (filters.status !== "ALL" ? 1 : 0) + (filters.source !== "ALL" ? 1 : 0) + (filters.period !== "ALL" ? 1 : 0) + (filters.recipientId ? 1 : 0);
}

/** 거르기가 바뀌면 다른 목록이므로 쿼리 키에 넣습니다. */
export function filtersKey(filters: VisitLogFilters): readonly string[] {
  return [filters.status, filters.source, filters.period, filters.recipientId ?? ""];
}
