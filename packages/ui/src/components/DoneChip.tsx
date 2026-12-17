import type { ReactNode } from "react";
import { cx } from "./cx.js";

export type DoneChipProps = {
  /** 칩 글자. 기본 "완료" */
  children?: ReactNode;
  className?: string;
};

/**
 * 완료 칩: 끝난 일을 알리는 옅은 초록 칩입니다. 누르는 것이 아니라 테두리가 없습니다.
 * 작은 버튼과 높이가 같아 목록 줄에서 버튼 자리에 그대로 둘 수 있습니다.
 */
export function DoneChip({ children = "완료", className }: DoneChipProps) {
  return (
    <span className={cx("cn-done-chip", className)}>
      {/* KRDS 아이콘에 동그라미 없는 선 체크가 없어 직접 그립니다. */}
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M5 12.5l4.5 4.5L19 7.5" />
      </svg>
      {children}
    </span>
  );
}
