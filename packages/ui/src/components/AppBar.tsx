import type { ReactNode } from "react";
import { Icon } from "./Icon.js";

export type AppBarProps = {
  title: ReactNode;
  /** 있으면 왼쪽에 뒤로 버튼을 둡니다. */
  onBack?: () => void;
  backLabel?: string;
  /** 오른쪽 버튼 자리 */
  trailing?: ReactNode;
};

/** 화면 제목 줄. */
export function AppBar({ title, onBack, backLabel = "뒤로", trailing }: AppBarProps) {
  return (
    <header className="cn-appbar">
      {onBack ? (
        <button type="button" className="krds-btn icon medium" onClick={onBack}>
          <span className="sr-only">{backLabel}</span>
          <Icon name="angle" />
        </button>
      ) : null}
      <h1 className="cn-appbar-title">{title}</h1>
      {trailing}
    </header>
  );
}
