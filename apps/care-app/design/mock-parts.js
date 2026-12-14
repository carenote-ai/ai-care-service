// 시안 공통 부품(긴급 알림 창 st-010-alert.html, 사건 대응 st-020-response.html이 같이 씀).
// 여기를 고치면 두 시안이 함께 바뀝니다. 방향이 정해지면 packages/ui로 옮기고 지웁니다.
import "./mock-parts.css";
import { createElement as h } from "react";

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
