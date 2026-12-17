import { FilterBar, type FilterBarFilter } from "@ai-care/ui";
import {
  PERIOD_FILTER_OPTIONS,
  SOURCE_FILTER_OPTIONS,
  STATUS_FILTER_OPTIONS,
  type PeriodFilter,
  type SourceFilter,
  type StatusFilter,
  type VisitLogFilters,
} from "../../features/visitLogList/filters.js";

export interface FilterPanelProps {
  filters: VisitLogFilters;
  onChange: (next: VisitLogFilters) => void;
  /** 거를 수 있는 대상자(배정된 대상자). 아직 못 받았으면 대상자 거르기는 "전체"만 보입니다. */
  recipients: ReadonlyArray<{ id: string; name: string }>;
}

/** "전체"는 부품이 목록 맨 위에 넣으므로 선택지에서 뺍니다. */
const without = <V extends string>(options: ReadonlyArray<{ value: V; label: string }>) => options.filter((o) => o.value !== "ALL");

/** 거르기(명세 05장 CW-040): 대상자, 기간, 입력 경로, 상태. */
export function FilterPanel({ filters, onChange, recipients }: FilterPanelProps) {
  const list: FilterBarFilter[] = [
    { name: "대상자", options: recipients.map((r) => ({ value: r.id, label: `${r.name} 님` })), value: filters.recipientId },
    { name: "기간", options: without(PERIOD_FILTER_OPTIONS), value: filters.period === "ALL" ? null : filters.period },
    { name: "입력 경로", options: without(SOURCE_FILTER_OPTIONS), value: filters.source === "ALL" ? null : filters.source },
    { name: "상태", options: without(STATUS_FILTER_OPTIONS), value: filters.status === "ALL" ? null : filters.status },
  ];
  const change = (name: string, value: string | null) => {
    if (name === "상태") onChange({ ...filters, status: (value ?? "ALL") as StatusFilter });
    else if (name === "입력 경로") onChange({ ...filters, source: (value ?? "ALL") as SourceFilter });
    else if (name === "기간") onChange({ ...filters, period: (value ?? "ALL") as PeriodFilter });
    else onChange({ ...filters, recipientId: value });
  };
  return <FilterBar filters={list} onChange={change} label="거르기" />;
}
