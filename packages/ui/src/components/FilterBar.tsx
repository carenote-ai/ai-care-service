import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

export type FilterBarOption = { value: string; label: string };

export type FilterBarFilter = {
  /** 필터 이름. 칩에 그대로 보이고(아직 고르지 않았을 때) 목록의 이름이 됩니다. 예: "상태" */
  name: string;
  options: readonly FilterBarOption[];
  /** 고른 값. 고르지 않았으면(전체) `null` */
  value: string | null;
};

export type FilterBarProps = {
  filters: readonly FilterBarFilter[];
  /** 값을 골랐을 때. "전체"를 고르면 `null` */
  onChange: (name: string, value: string | null) => void;
  /** 목록 맨 위의 "전체" 글자 */
  allLabel?: string;
  /** 줄 전체의 화면 읽기 이름 */
  label?: string;
  /** 이름 검색 칸의 안내 글자 */
  searchPlaceholder?: string;
};

/** 목록에 이름 검색 칸을 두는 기준: 고를 값이 이 수를 넘으면 검색 칸을 보입니다. */
export const FILTER_SEARCH_FROM = 7;

/**
 * 필터 고르기 줄. 칩을 누르면 그 칩 바로 아래에 목록이 겹쳐 뜹니다(본문을 밀지 않음).
 * 값이 많으면 목록은 최대 높이 안에서 스크롤하고 위에 검색 칸이 생깁니다.
 * 목록 밖을 누르거나 Esc를 누르면 닫고, 목록이 화면 밖으로 나가면 안으로 당깁니다(명세 05장 ST-030).
 */
export function FilterBar({ filters, onChange, allLabel = "전체", label = "필터", searchPlaceholder = "이름 검색" }: FilterBarProps) {
  const [open, setOpen] = useState<{ name: string; chip: HTMLElement } | null>(null);
  const [query, setQuery] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const current = open ? filters.find((f) => f.name === open.name) : undefined;

  // 목록의 왼쪽을 누른 칩의 왼쪽에 맞추고, 화면 밖으로 나가면 양쪽 여백 12px 안으로 당깁니다.
  useLayoutEffect(() => {
    if (!open || !menu.current || !root.current) return;
    const box = root.current.getBoundingClientRect();
    const left = open.chip.getBoundingClientRect().left - box.left;
    menu.current.style.left = `${Math.max(12, Math.min(left, box.width - 12 - menu.current.offsetWidth))}px`;
  }, [open, query]);

  useEffect(() => {
    if (!open) return undefined;
    const away = (e: PointerEvent) => {
      if (!(e.target instanceof Node) || !root.current?.contains(e.target)) setOpen(null);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(null);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  const options = current?.options ?? [];
  const shown = options.filter((o) => o.label.includes(query.trim()));
  const choose = (value: string | null) => {
    if (open) onChange(open.name, value);
    setOpen(null);
  };
  const item = (value: string | null, text: string) => (
    <button key={value ?? "__all"} type="button" role="menuitemradio" aria-checked={current?.value === value} onClick={() => choose(value)}>
      {text}
    </button>
  );

  return (
    <div className="cn-filterbar" ref={root}>
      <div className="cn-filters" role="group" aria-label={label}>
        {filters.map((filter) => {
          const picked = filter.options.find((o) => o.value === filter.value);
          return (
            <button
              key={filter.name}
              type="button"
              className={picked ? "on" : undefined}
              aria-haspopup="menu"
              aria-expanded={open?.name === filter.name}
              aria-controls={open?.name === filter.name ? menuId : undefined}
              onClick={(e) => {
                setQuery("");
                setOpen(open?.name === filter.name ? null : { name: filter.name, chip: e.currentTarget });
              }}
            >
              {picked ? picked.label : filter.name}
            </button>
          );
        })}
      </div>
      {open && current ? (
        <div className="cn-menu" id={menuId} role="menu" aria-label={current.name} ref={menu}>
          {options.length > FILTER_SEARCH_FROM ? (
            <input
              className="cn-menu-search"
              type="search"
              placeholder={searchPlaceholder}
              aria-label={`${current.name} 검색`}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          ) : null}
          <div className="cn-menu-list">
            {query.trim() ? null : item(null, allLabel)}
            {shown.map((o) => item(o.value, o.label))}
            {shown.length ? null : <p className="cn-menu-none">찾는 이름이 없습니다</p>}
          </div>
        </div>
      ) : null}
    </div>
  );
}
