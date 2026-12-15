import type { ReactNode } from "react";
import { CountRing, shortTime, type CountRingTone } from "./CountRing.js";
import { cx } from "./cx.js";

export type RingTimerProps = {
  tone: CountRingTone;
  /** 남은 비율(0~1) */
  ratio: number;
  /** 남은 초. 고리 안 숫자를 만듭니다. */
  seconds: number;
  /** 글자 앞부분. 예: "조치까지", "119까지" */
  label: ReactNode;
  /** 크게 보일 남은 시간. 예: "0:42" */
  time: ReactNode;
  /** 시간이 지나면 일어날 일 한 줄. 예: "지나면 2차 담당자에게 알립니다" */
  sub?: ReactNode;
  /** 오른쪽에 붙는 작은 버튼(예: "상태 확인됨") */
  action?: ReactNode;
  /** 화면 읽기 도구가 읽을 이름. 없으면 글자를 그대로 읽습니다. */
  ariaLabel?: string;
};

/**
 * 남은 시간 줄: 왼쪽에 고리(안에 짧은 숫자), 오른쪽에 "조치까지 0:42"와 한 줄 안내.
 * 사건 대응(`ST-020`)의 남은 시간입니다. 긴급 창과 같은 `CountRing`을 씁니다.
 */
export function RingTimer({ tone, ratio, seconds, label, time, sub, action, ariaLabel }: RingTimerProps) {
  return (
    <div className={cx("cn-ringtimer", `cn-tone-${tone}`)}>
      <CountRing size={56} ratio={ratio} text={shortTime(seconds)} />
      <div className="cn-ringtimer-text" role="timer" aria-label={ariaLabel}>
        <span className="cn-ringtimer-main">
          {label} <b>{time}</b>
        </span>
        {sub ? <span className="cn-ringtimer-sub">{sub}</span> : null}
      </div>
      {action}
    </div>
  );
}
