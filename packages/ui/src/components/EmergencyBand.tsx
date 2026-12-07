import type { ReactNode } from "react";
import { Icon } from "./Icon.js";

export type EmergencyBandProps = {
  children: ReactNode;
  /** 있으면 띠 전체가 버튼입니다(예: 진행 중 사건으로 이동). */
  onClick?: () => void;
  /** 스크롤해도 화면 맨 위에 붙어 있게 합니다(어느 화면에서나 남겨 두는 띠). */
  sticky?: boolean;
};

/** 긴급 띠. 화면 맨 위에 붙는 빨간 띠입니다. */
export function EmergencyBand({ children, onClick, sticky = false }: EmergencyBandProps) {
  const className = sticky ? "cn-band sticky" : "cn-band";
  const body = (
    <>
      <span>{children}</span>
      {onClick ? <Icon name="angle" /> : null}
    </>
  );
  if (onClick) {
    return (
      <button type="button" className={className} onClick={onClick}>
        {body}
      </button>
    );
  }
  return (
    <div className={className} role="alert">
      {body}
    </div>
  );
}
