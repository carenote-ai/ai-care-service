import type { CSSProperties, ReactNode } from "react";
import { cx } from "./cx.js";

export type CountRingTone = "danger" | "warning" | "success" | "info";
export type CountRingIconName = "alert" | "check" | "wave";

export type CountRingProps = {
  /** 상태 색. 바깥 요소가 `cn-tone-*` 클래스를 이미 줬으면 생략합니다. */
  tone?: CountRingTone;
  /** 지름(px). 기본 48 */
  size?: number;
  /** 남은 비율(0~1). 없으면 옅은 고리만 그립니다(남은 시간이 없는 사건). 계산은 화면이 서버 시각 기준으로 합니다. */
  ratio?: number;
  /** 고리 안 짧은 숫자. 예: "16초", "1:48". 없으면 `icon`을 그립니다. */
  text?: string;
  /** 고리 안 아이콘 */
  icon?: CountRingIconName;
  /** 아이콘을 색 원 위에 흰색으로 올립니다(한 건 화면의 큰 표시). */
  filled?: boolean;
};

/** 고리 두께(px). 큰 고리(96px 이상)는 8, 작은 고리는 4. */
export function ringStroke(size: number): number {
  return size >= 96 ? 8 : 4;
}

/** 고리 안에 넣는 짧은 남은 시간: 1분 미만은 "16초", 그 이상은 "1:48". */
export function shortTime(seconds: number): string {
  const sec = Math.max(0, Math.ceil(seconds));
  return sec < 60 ? `${sec}초` : `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

const svgProps = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

/** 굵은 느낌표(채운 모양) */
function AlertGlyph() {
  return (
    <svg {...svgProps} fill="currentColor" stroke="none">
      <path d="M12 3.2c1.3 0 2.3 1.1 2.2 2.4l-.6 8.2a1.6 1.6 0 0 1-3.2 0l-.6-8.2A2.2 2.2 0 0 1 12 3.2z" />
      <circle cx="12" cy="18.6" r="2.1" />
    </svg>
  );
}

/** 움직임이 잡혔다는 뜻의 물결 선(회복 확인 대기) */
function WaveGlyph() {
  return (
    <svg {...svgProps} strokeWidth={2.6}>
      <path d="M3 12.5h3.6l2.4-6 4 11.5 2.6-5.5H21" />
    </svg>
  );
}

/** 사람이 확인했다는 뜻의 확인 표시(담당자가 상태를 확인한 회복 확인 대기) */
function CheckGlyph() {
  return (
    <svg {...svgProps} strokeWidth={2.6}>
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

const GLYPH: Record<CountRingIconName, () => ReactNode> = { alert: AlertGlyph, check: CheckGlyph, wave: WaveGlyph };

/**
 * 남은 시간 고리. 긴급 창(`ST-010`)의 카드와 사건 대응(`ST-020`)이 같은 부품을 씁니다(명세 05장).
 * 고리는 꾸밈이라 화면 읽기 도구에는 숨기고, 남은 시간은 바깥의 `role="timer"` 글자가 전합니다.
 */
export function CountRing({ tone, size = 48, ratio, text, icon = "wave", filled = false }: CountRingProps) {
  const stroke = ringStroke(size);
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const Glyph = GLYPH[icon];
  const style = { "--size": `${size / 10}rem`, "--stroke": `${stroke / 10}rem` } as CSSProperties;
  return (
    <span className={cx("cn-cring", tone && `cn-tone-${tone}`)} style={style} aria-hidden="true">
      <svg viewBox={`0 0 ${size} ${size}`}>
        <circle className="track" cx={size / 2} cy={size / 2} r={r} strokeWidth={stroke} />
        {ratio === undefined ? null : (
          <circle
            className="fill"
            cx={size / 2}
            cy={size / 2}
            r={r}
            strokeWidth={stroke}
            strokeDasharray={c}
            strokeDashoffset={c * (1 - Math.min(1, Math.max(0, ratio)))}
          />
        )}
      </svg>
      {text !== undefined ? (
        <span className="cn-cring-text">{text}</span>
      ) : (
        <span className={filled ? "cn-cring-dot" : "cn-cring-icon"}>
          <Glyph />
        </span>
      )}
    </span>
  );
}
