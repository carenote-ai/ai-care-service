import type { ReactNode } from "react";
import { cx } from "./cx.js";

export type ActionBarProps = {
  /** 조치 버튼들(`Button`). 글자 크기 1.3배 이상에서는 첫 버튼이 위 줄 전체를 차지합니다. */
  children: ReactNode;
  label?: string;
  /** 버튼 위에 두는 한 줄 안내(예: "빠진 항목 2개가 있습니다", 버튼이 없을 때의 사유). 버튼 없이 안내만 둘 수도 있습니다. */
  note?: ReactNode;
};

/** 화면 아래에 고정하는 조치 버튼 줄(문서 11-3). 버튼은 스크롤 없이 늘 보입니다. */
export function ActionBar({ children, label = "조치", note }: ActionBarProps) {
  return (
    <div className={cx("cn-actions", note ? "has-note" : undefined)} role="group" aria-label={label}>
      {note ? <p className="cn-actions-note">{note}</p> : null}
      {children}
    </div>
  );
}
