import { Button, Card, ChoiceChips } from "@ai-care/ui";
import { useId, useState } from "react";
import {
  DEFAULT_FILTERS,
  PERIOD_FILTER_OPTIONS,
  STATUS_FILTER_OPTIONS,
  TYPE_FILTER_OPTIONS,
  activeFilterCount,
  type IncidentFilters,
  type PeriodFilter,
  type StatusFilter,
} from "../../features/incidentList/filters.js";

export interface FilterPanelProps {
  filters: IncidentFilters;
  onChange: (next: IncidentFilters) => void;
  /** 거를 수 있는 대상자(배정된 대상자). 아직 못 받았으면 대상자 거르기는 "전체"만 보입니다. */
  recipients: ReadonlyArray<{ id: string; name: string }>;
}

/** 거르기(명세 05장 ST-030): 상태, 종류, 기간, 대상자. 접어 두었다가 "거르기"를 눌러 펼칩니다. */
export function FilterPanel({ filters, onChange, recipients }: FilterPanelProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const count = activeFilterCount(filters);
  // 접혀 있을 때는 버튼만 두고, 펼쳤을 때만 카드로 감쌉니다(버튼 하나가 카드 안에 혼자 있지 않게).
  const Wrap = open ? Card : "div";
  return (
    <Wrap>
      <div className="flex items-center justify-between gap-3">
        <Button
          variant="secondary"
          size="medium"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((value) => !value)}
        >
          {count > 0 ? `거르기 (${count})` : "거르기"}
        </Button>
        {count > 0 ? (
          <Button variant="tertiary" size="medium" onClick={() => onChange(DEFAULT_FILTERS)}>
            거르기 지우기
          </Button>
        ) : null}
      </div>
      {open ? (
        <div id={panelId} className="flex flex-col gap-3">
          <ChoiceChips<StatusFilter>
            label="상태"
            options={STATUS_FILTER_OPTIONS}
            value={filters.status}
            onChange={(status) => onChange({ ...filters, status })}
          />
          <ChoiceChips
            label="종류"
            options={TYPE_FILTER_OPTIONS}
            value={filters.type}
            onChange={(type) => onChange({ ...filters, type })}
          />
          <ChoiceChips<PeriodFilter>
            label="기간"
            options={PERIOD_FILTER_OPTIONS}
            value={filters.period}
            onChange={(period) => onChange({ ...filters, period })}
          />
          <ChoiceChips
            label="대상자"
            options={[{ value: "ALL", label: "전체" }, ...recipients.map((r) => ({ value: r.id, label: r.name }))]}
            value={filters.recipientId ?? "ALL"}
            onChange={(value) => onChange({ ...filters, recipientId: value === "ALL" ? null : value })}
          />
        </div>
      ) : null}
    </Wrap>
  );
}
