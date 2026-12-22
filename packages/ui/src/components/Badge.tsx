import type { ReactNode } from "react";
import { cx } from "./cx.js";

/**
 * 배지 색. 상태 색은 명세 01장 10을 따릅니다:
 * 정상 `information`(파랑), 주의 `warning`(주황), 위험 `danger`(빨강).
 * `primary`(초록)는 상태가 아니라 고른 것·강조에만 씁니다.
 */
export type BadgeTone = "information" | "warning" | "danger" | "success" | "gray" | "primary";

export type BadgeProps = {
  tone: BadgeTone;
  /** `light`: 옅은 바탕(기본), `solid`: 칠한 바탕, `outline`: 테두리 */
  appearance?: "light" | "solid" | "outline";
  size?: "medium" | "large";
  /** 배지는 색만으로 뜻을 전하지 않습니다. 글자를 꼭 넣습니다. */
  children: ReactNode;
  className?: string;
};

/**
 * KRDS 배지(`krds-badge`). 앱의 모든 칩은 이 부품 하나를 씁니다.
 * 기본 크기는 폰 화면에서 높이 20px·글자 12px 한 가지이고(`components.css`의 "앱 전체 칩"), 화면마다 크기를 덮어쓰지 않습니다.
 */
export function Badge({ tone, appearance = "light", size = "medium", children, className }: BadgeProps) {
  const color =
    appearance === "solid" ? `bg-${tone}` : appearance === "outline" ? `outline-${tone}` : `bg-light-${tone}`;
  return <span className={cx("krds-badge", color, size === "large" && "large", className)}>{children}</span>;
}
