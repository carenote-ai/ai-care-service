import type { ReactNode } from "react";

export type ActionBarProps = {
  /** 조치 버튼들(`Button`). 글자 크기 1.3배 이상에서는 첫 버튼이 위 줄 전체를 차지합니다. */
  children: ReactNode;
  label?: string;
};

/** 화면 아래에 고정하는 조치 버튼 줄(문서 11-3). 버튼은 스크롤 없이 늘 보입니다. */
export function ActionBar({ children, label = "조치" }: ActionBarProps) {
  return (
    <div className="cn-actions" role="group" aria-label={label}>
      {children}
    </div>
  );
}
