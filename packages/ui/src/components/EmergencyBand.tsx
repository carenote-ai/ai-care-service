import type { ReactNode } from "react";
import { Icon } from "./Icon.js";

export type EmergencyBandProps = {
  children: ReactNode;
  /** 있으면 띠 전체가 버튼입니다(예: 진행 중 사건으로 이동). */
  onClick?: () => void;
};

/** 긴급 띠. 화면 맨 위에 붙는 빨간 띠입니다. */
export function EmergencyBand({ children, onClick }: EmergencyBandProps) {
  const body = (
    <>
      <span>{children}</span>
      {onClick ? <Icon name="angle" /> : null}
    </>
  );
  if (onClick) {
    return (
      <button type="button" className="cn-band" onClick={onClick}>
        {body}
      </button>
    );
  }
  return (
    <div className="cn-band" role="alert">
      {body}
    </div>
  );
}
