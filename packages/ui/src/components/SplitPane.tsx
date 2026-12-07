import type { ReactNode } from "react";

export type SplitPaneProps = {
  /** 오른쪽 칸 위쪽(요약, 점수) */
  primary: ReactNode;
  /** 왼쪽 칸(플레이어). 모바일에서는 `primary` 아래에 옵니다. */
  side: ReactNode;
  /** 오른쪽 칸 아래쪽(보호자 상태, 조치 버튼 줄) */
  secondary?: ReactNode;
};

/**
 * 두 칸 배치. 폭 768px 미만에서는 `primary` → `side` → `secondary` 순서로 한 줄에 쌓고,
 * 768px 이상에서는 왼쪽에 `side`, 오른쪽에 `primary`와 `secondary`를 둡니다(명세 01장 10, 05장 `ST-020` PC 배치).
 * 조치 버튼 줄(`ActionBar`)은 `secondary`에 두면 두 배치 모두에서 화면 아래에 붙어 있습니다.
 */
export function SplitPane({ primary, side, secondary }: SplitPaneProps) {
  return (
    <div className="cn-split">
      <div className="cn-split-part">{primary}</div>
      <div className="cn-split-side">{side}</div>
      <div className="cn-split-part after">{secondary}</div>
    </div>
  );
}
