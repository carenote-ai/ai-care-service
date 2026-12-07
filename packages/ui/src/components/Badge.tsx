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

/** KRDS 배지(`krds-badge`). */
export function Badge({ tone, appearance = "light", size = "medium", children, className }: BadgeProps) {
  const color =
    appearance === "solid" ? `bg-${tone}` : appearance === "outline" ? `outline-${tone}` : `bg-light-${tone}`;
  return <span className={cx("krds-badge", color, size === "large" && "large", className)}>{children}</span>;
}
