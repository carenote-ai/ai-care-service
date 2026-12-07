import type { ReactNode } from "react";

export type MediaSlotProps = {
  /** 화면 읽기 이름. 예: "낙상 직전 10초" */
  label: string;
  children?: ReactNode;
};

/**
 * 재생 화면이 들어갈 자리(스켈레톤 플레이어, 영상). 플레이어가 없으면 안내 글자만 보입니다.
 * PC 배치에서는 왼쪽 칸을 채웁니다(명세 05장 `ST-020`).
 */
export function MediaSlot({ label, children }: MediaSlotProps) {
  return (
    <section className="cn-media" aria-label={label}>
      {children}
    </section>
  );
}
