import { useEffect, useId, useRef, useState } from "react";
import { FILTER_SEARCH_FROM } from "./FilterBar.js";
import { cx } from "./cx.js";

export type PickFieldOption = { value: string; label: string };

export type PickFieldProps = {
  /** 칸 이름. 버튼과 목록의 화면 읽기 이름이 됩니다. 예: "대상자" */
  label: string;
  /** 고른 값. 고르지 않았으면 `null` */
  value: string | null;
  options: readonly PickFieldOption[];
  onChange: (value: string) => void;
  /** 고르기 전에 버튼에 보일 글자. 기본은 "{label} 선택"(예: "대상자 선택") */
  placeholder?: string;
  /** 이름처럼 찾아서 고르는 값이면 참. 값이 7개를 넘을 때 목록 위에 검색 칸을 둡니다. 날짜처럼 순서대로 고르는 값은 거짓 */
  search?: boolean;
  /** 검색 칸의 안내 글자 */
  searchPlaceholder?: string;
  disabled?: boolean;
  /** 빠진 필수 항목이면 빨간 테두리 */
  invalid?: boolean;
  /** 버튼의 id(빠진 항목으로 옮길 때 씀) */
  id?: string;
};

/**
 * 값 하나를 고르는 칸(대상자, 일자). 값이 적힌 버튼을 누르면 그 아래에 목록이 뜨고, 고르면 닫힙니다.
 * 입력 칸(select)이 아니라 버튼이라 글자를 보조 글자와 같은 13px로 둡니다(12/21 사용자 결정). 목록 모양은 `FilterBar`와 같습니다(`cn-menu`).
 * 목록 밖을 누르거나 Esc를 누르면 닫습니다(명세 05장 `CW-020`·`CW-030`, 부록 B 336번).
 */
export function PickField({
  label,
  value,
  options,
  onChange,
  placeholder,
  search = false,
  searchPlaceholder = "이름 검색",
  disabled = false,
  invalid = false,
  id,
}: PickFieldProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return undefined;
    const away = (e: PointerEvent) => {
      if (!(e.target instanceof Node) || !root.current?.contains(e.target)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  const picked = options.find((o) => o.value === value);
  const shown = options.filter((o) => o.label.includes(query.trim()));
  const text = picked?.label ?? placeholder ?? `${label} 선택`;
  const searching = search && options.length > FILTER_SEARCH_FROM;

  return (
    <div className={cx("cn-pickfield", invalid ? "invalid" : undefined)} ref={root}>
      <button
        type="button"
        id={id}
        className={cx("cn-pickfield-value", picked ? undefined : "empty")}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={picked ? `${label} ${text}` : text}
        aria-invalid={invalid || undefined}
        disabled={disabled}
        onClick={() => {
          setQuery("");
          setOpen(!open);
        }}
      >
        {text}
      </button>
      {open ? (
        <div className="cn-menu" id={menuId} role="menu" aria-label={label}>
          {searching ? (
            <input
              className="cn-menu-search"
              type="search"
              placeholder={searchPlaceholder}
              aria-label={`${label} 검색`}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          ) : null}
          <div className="cn-menu-list">
            {shown.map((o) => (
              <button
                key={o.value}
                type="button"
                role="menuitemradio"
                aria-checked={o.value === value}
                onClick={() => {
                  onChange(o.value);
                  setOpen(false);
                }}
              >
                {o.label}
              </button>
            ))}
            {shown.length || !searching ? null : <p className="cn-menu-none">찾는 이름이 없습니다</p>}
          </div>
        </div>
      ) : null}
    </div>
  );
}
