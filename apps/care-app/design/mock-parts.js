// 시안 공통 부품(긴급 알림 창, 사건 대응, 사건 목록, 보호자 보고서 목록 시안이 같이 씀).
// 여기를 고치면 두 시안이 함께 바뀝니다. 방향이 정해지면 packages/ui로 옮기고 지웁니다.
import "./mock-parts.css";
import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from "react";

const svg = (children, props = {}) =>
  h("svg", { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true, ...props }, children);

/** 굵은 느낌표(채운 모양) */
export const AlertIcon = () =>
  svg([h("path", { key: 1, d: "M12 3.2c1.3 0 2.3 1.1 2.2 2.4l-.6 8.2a1.6 1.6 0 0 1-3.2 0l-.6-8.2A2.2 2.2 0 0 1 12 3.2z" }), h("circle", { key: 2, cx: 12, cy: 18.6, r: 2.1 })], { fill: "currentColor", stroke: "none" });
/** 움직임이 잡혔다는 뜻의 물결 선(회복 확인 대기) */
export const WaveIcon = () => svg(h("path", { d: "M3 12.5h3.6l2.4-6 4 11.5 2.6-5.5H21" }), { strokeWidth: 2.6 });

/** 고리 안에 넣는 짧은 남은 시간: 1분 미만은 "16초", 그 이상은 "1:48". */
export const shortTime = (sec) => (sec < 60 ? `${sec}초` : `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`);

/** 고리 두께(px). 큰 고리(96px 이상)는 8, 작은 고리는 4. 두 시안이 이 한 곳의 값을 씁니다. */
export const ringStroke = (size) => (size >= 96 ? 8 : 4);

/**
 * 남은 시간 고리. 색은 바깥의 `mock-tone-*` 클래스가 정합니다.
 * @param {{ size?: number, ratio?: number, text?: string, icon?: any, filled?: boolean }} props
 *  - size: 지름(px). 기본 48
 *  - ratio: 남은 비율(0~1). 없으면 옅은 고리만 그립니다(남은 시간이 없는 사건)
 *  - text: 고리 안 숫자("16초"). 없으면 icon을 그립니다
 *  - filled: icon을 색 원 위에 흰색으로 올립니다(1건 화면의 큰 표시)
 */
export function CountRing({ size = 48, ratio, text, icon, filled = false }) {
  const stroke = ringStroke(size);
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  return h(
    "span",
    { className: "mock-cring", style: { "--size": `${size / 10}rem`, "--stroke": `${stroke / 10}rem` }, "aria-hidden": true },
    h(
      "svg",
      { viewBox: `0 0 ${size} ${size}` },
      h("circle", { className: "track", cx: size / 2, cy: size / 2, r, strokeWidth: stroke }),
      ratio === undefined ? null : h("circle", { className: "fill", cx: size / 2, cy: size / 2, r, strokeWidth: stroke, strokeDasharray: c, strokeDashoffset: c * (1 - Math.min(1, Math.max(0, ratio))) }),
    ),
    text !== undefined ? h("span", { className: "mock-cring-text" }, text) : filled ? h("span", { className: "mock-cring-dot" }, icon) : h("span", { className: "mock-cring-icon" }, icon),
  );
}

/** 목록에 이름 검색 칸을 두는 기준: 고를 값이 이 수를 넘으면 검색 칸을 보입니다. */
export const FILTER_SEARCH_FROM = 7;

/**
 * 필터 고르기 줄. 칩을 누르면 그 칩 바로 아래에 목록이 겹쳐 뜹니다(본문을 밀지 않음).
 * 값이 몇 개든 같은 모양입니다: 목록은 최대 높이 안에서 스크롤하고, 값이 많으면 위에 검색 칸이 생깁니다.
 * 목록 밖을 누르거나 Esc를 누르면 닫습니다.
 * @param {{ filters: Record<string, string[]>, picked: Record<string, string | undefined>, onPick: (name: string, value: string | undefined) => void, all?: string, show?: (name: string, value: string) => string }} props
 *  - filters: 필터 이름 → 고를 값들("전체"는 부품이 맨 위에 넣습니다)
 *  - picked: 필터 이름 → 고른 값(없으면 전체)
 *  - show: 칩과 목록에 보일 글자(예: 이름 뒤에 " 님")
 */
export function FilterBar({ filters, picked, onPick, all = "전체", show = (_name, value) => value }) {
  const [open, setOpen] = useState(null);
  const [query, setQuery] = useState("");
  const root = useRef(null);
  const menu = useRef(null);
  const toggle = (name, el) => {
    setQuery("");
    setOpen(open?.name === name ? null : { name, chip: el });
  };
  // 목록의 왼쪽을 누른 칩의 왼쪽에 맞춥니다. 목록 폭은 내용에 맞춰 CSS가 정합니다(130~180px).
  // 그 자리에서 화면 밖으로 나가면 양쪽 여백 12px 안으로 당깁니다(좁은 화면, 칩 줄이 옆으로 밀린 때).
  useLayoutEffect(() => {
    if (!open || !menu.current) return;
    const box = root.current.getBoundingClientRect();
    const left = open.chip.getBoundingClientRect().left - box.left;
    menu.current.style.left = `${Math.max(12, Math.min(left, box.width - 12 - menu.current.offsetWidth))}px`;
  }, [open, query]);
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => (root.current?.contains(e.target) ? null : setOpen(null));
    const esc = (e) => (e.key === "Escape" ? setOpen(null) : null);
    globalThis.document.addEventListener("pointerdown", away);
    globalThis.document.addEventListener("keydown", esc);
    return () => (globalThis.document.removeEventListener("pointerdown", away), globalThis.document.removeEventListener("keydown", esc));
  }, [open]);
  const values = open ? filters[open.name] : [];
  const shown = values.filter((v) => v.includes(query.trim()));
  const choose = (value) => (onPick(open.name, value), setOpen(null));
  const item = (value, label) => h("button", { key: label, type: "button", role: "menuitemradio", "aria-checked": picked[open.name] === value, onClick: () => choose(value) }, label);
  return h(
    "div",
    { className: "mock-filterbar", ref: root },
    h(
      "div",
      { className: "mock-filters", role: "group", "aria-label": "필터" },
      Object.keys(filters).map((name) =>
        h("button", { key: name, type: "button", className: picked[name] ? "on" : undefined, "aria-haspopup": "menu", "aria-expanded": open?.name === name, onClick: (e) => toggle(name, e.currentTarget) }, picked[name] ? show(name, picked[name]) : name),
      ),
    ),
    open
      ? h(
          "div",
          { className: "mock-menu", role: "menu", "aria-label": open.name, ref: menu },
          values.length > FILTER_SEARCH_FROM
            ? h("input", { className: "mock-menu-search", type: "search", placeholder: "이름 검색", "aria-label": `${open.name} 검색`, value: query, onChange: (e) => setQuery(e.target.value) })
            : null,
          h(
            "div",
            { className: "mock-menu-list" },
            query.trim() ? null : item(undefined, all),
            shown.map((v) => item(v, show(open.name, v))),
            shown.length ? null : h("p", { className: "mock-menu-none" }, "찾는 이름이 없습니다"),
          ),
        )
      : null,
  );
}

/**
 * 값 하나를 고르는 칸(대상자, 일자). 값이 적힌 버튼을 누르면 그 아래에 목록이 뜨고, 고르면 닫힙니다.
 * 입력 칸(select)이 아니라 버튼이라 글자를 14px로 둘 수 있습니다. 목록 모양은 FilterBar와 같습니다(많으면 검색 칸).
 * @param {{ label: string, value: string, options: string[], onPick: (value: string) => void, show?: (value: string) => string, search?: boolean, disabled?: boolean }} props
 *  - search: 이름처럼 찾아서 고르는 값이면 true(값이 7개를 넘을 때 검색 칸). 날짜처럼 순서대로 고르는 값은 false
 */
export function PickField({ label, value, options, onPick, show = (v) => v, search = false, disabled = false }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const root = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => (root.current?.contains(e.target) ? null : setOpen(false));
    const esc = (e) => (e.key === "Escape" ? setOpen(false) : null);
    globalThis.document.addEventListener("pointerdown", away);
    globalThis.document.addEventListener("keydown", esc);
    return () => (globalThis.document.removeEventListener("pointerdown", away), globalThis.document.removeEventListener("keydown", esc));
  }, [open]);
  const shown = options.filter((v) => v.includes(query.trim()));
  return h(
    "div",
    { className: "mock-pickfield", ref: root },
    h("button", { type: "button", className: "mock-pickfield-value", "aria-haspopup": "menu", "aria-expanded": open, "aria-label": `${label} ${show(value)}`, disabled, onClick: () => (setQuery(""), setOpen(!open)) }, show(value)),
    open
      ? h(
          "div",
          { className: "mock-menu", role: "menu", "aria-label": label },
          search && options.length > FILTER_SEARCH_FROM ? h("input", { className: "mock-menu-search", type: "search", placeholder: "이름 검색", "aria-label": `${label} 검색`, value: query, onChange: (e) => setQuery(e.target.value) }) : null,
          h(
            "div",
            { className: "mock-menu-list" },
            shown.map((v) => h("button", { key: v, type: "button", role: "menuitemradio", "aria-checked": v === value, onClick: () => (onPick(v), setOpen(false)) }, show(v))),
            shown.length ? null : h("p", { className: "mock-menu-none" }, "찾는 이름이 없습니다"),
          ),
        )
      : null,
  );
}
