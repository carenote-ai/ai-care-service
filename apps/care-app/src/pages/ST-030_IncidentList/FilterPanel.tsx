import { FilterBar, type FilterBarFilter } from "@ai-care/ui";
import {
  PERIOD_FILTER_OPTIONS,
  STATUS_FILTER_OPTIONS,
  TYPE_FILTER_OPTIONS,
  type IncidentFilters,
  type PeriodFilter,
  type StatusFilter,
} from "../../features/incidentList/filters.js";
import type { IncidentType } from "@ai-care/contracts";

export interface FilterPanelProps {
  filters: IncidentFilters;
  onChange: (next: IncidentFilters) => void;
  /** 거를 수 있는 대상자(배정된 대상자). 아직 못 받았으면 대상자 거르기는 "전체"만 보입니다. */
  recipients: ReadonlyArray<{ id: string; name: string }>;
}

/** "전체"는 부품이 목록 맨 위에 넣으므로 선택지에서 뺍니다. */
const without = <V extends string>(options: ReadonlyArray<{ value: V; label: string }>) => options.filter((o) => o.value !== "ALL");

/**
 * 거르기(명세 05장 ST-030): 상태, 종류, 기간, 대상자를 칩으로 두고, 칩을 누르면 그 아래에 고를 값 목록이 뜹니다.
 * 대상자가 7명을 넘으면 목록에 이름 검색 칸이 생깁니다.
 */
export function FilterPanel({ filters, onChange, recipients }: FilterPanelProps) {
  const list: FilterBarFilter[] = [
    { name: "상태", options: without(STATUS_FILTER_OPTIONS), value: filters.status === "ALL" ? null : filters.status },
    { name: "종류", options: without(TYPE_FILTER_OPTIONS), value: filters.type === "ALL" ? null : filters.type },
    { name: "기간", options: without(PERIOD_FILTER_OPTIONS), value: filters.period === "ALL" ? null : filters.period },
    { name: "대상자", options: recipients.map((r) => ({ value: r.id, label: `${r.name} 님` })), value: filters.recipientId },
  ];
  const change = (name: string, value: string | null) => {
    if (name === "상태") onChange({ ...filters, status: (value ?? "ALL") as StatusFilter });
    else if (name === "종류") onChange({ ...filters, type: (value ?? "ALL") as IncidentType | "ALL" });
    else if (name === "기간") onChange({ ...filters, period: (value ?? "ALL") as PeriodFilter });
    else onChange({ ...filters, recipientId: value });
  };
  return <FilterBar filters={list} onChange={change} label="거르기" />;
}
