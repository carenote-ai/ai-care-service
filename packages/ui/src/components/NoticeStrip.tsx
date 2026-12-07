import type { ReactNode } from "react";
import { Icon } from "./Icon.js";

export type NoticeStripProps = {
  children: ReactNode;
  onClose: () => void;
  closeLabel?: string;
  /** 띠의 화면 읽기 이름. 예: "일반 알림" */
  label?: string;
};

/** 화면 위쪽에 잠깐 보이는 일반 알림 띠(명세 03 F-NTF-02 "앱이 켜져 있을 때"). 긴급이 아니라 `status`로 읽힙니다. */
export function NoticeStrip({ children, onClose, closeLabel = "닫기", label }: NoticeStripProps) {
  return (
    <div className="cn-notice" role="status" aria-label={label}>
      <span>{children}</span>
      <button type="button" className="krds-btn tertiary xsmall icon" onClick={onClose}>
        <span className="sr-only">{closeLabel}</span>
        <Icon name="popup-close" />
      </button>
    </div>
  );
}
