import type { ReactNode } from "react";

export type TimerBarProps = {
  /** 남은 비율(0~1). 계산은 서버 시각 기준으로 화면이 합니다. */
  ratio: number;
  /** 크게 보일 남은 시간 글자. 예: "1분 20초 남음" */
  label: ReactNode;
  /** 오른쪽 보조 글자. 예: "지나면 보호자에게 알림" */
  hint?: ReactNode;
};

/** 남은 시간 막대. 막대는 꾸밈이고 남은 시간은 글자로 전합니다. */
export function TimerBar({ ratio, label, hint }: TimerBarProps) {
  const clamped = Math.min(1, Math.max(0, ratio));
  return (
    <div className="cn-timer">
      <div className="cn-timer-label">
        <span>{label}</span>
        {hint ? <span className="cn-timer-hint">{hint}</span> : null}
      </div>
      <div className="cn-timer-track" aria-hidden="true">
        <span className="cn-timer-fill" style={{ width: `${clamped * 100}%` }} />
      </div>
    </div>
  );
}
