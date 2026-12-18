import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

/**
 * 도움 요청 버튼을 눌러야 하는 시간(ms). 명세 05장 `RC-010`·03 F-DET-05 2번이 정한 3초입니다.
 * `config/detection.yaml`에 이 값의 키가 아직 없어 화면 상수로 둡니다(이슈 #171 PR 본문에 남김, 키는 공통 약속 PR).
 */
export const HOLD_MS = 3000;

const SIZE = 240;
const STROKE = 12;
const RADIUS = (SIZE - STROKE) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export interface HoldButtonProps {
  onComplete(): void;
  /** 시험에서 누르는 시간을 바꿉니다. */
  holdMs?: number;
}

/**
 * RC-010의 큰 "도움 요청" 버튼. 3초 동안 길게 눌러야 요청하고(오조작 방지), 누르는 동안 둥근 진행 표시를 보여 줍니다.
 * 3초가 되기 전에 손을 떼거나 화면 밖으로 벗어나면 아무것도 보내지 않습니다. 키보드(스페이스·엔터)도 같은 방식으로 3초 눌러야 합니다.
 */
export function HoldButton({ onComplete, holdMs = HOLD_MS }: HoldButtonProps) {
  const [progress, setProgress] = useState(0);
  const startedAt = useRef<number | null>(null);
  const frame = useRef<ReturnType<typeof setInterval> | null>(null);
  const done = useRef(false);

  const stop = () => {
    if (frame.current) clearInterval(frame.current);
    frame.current = null;
    startedAt.current = null;
    setProgress(0);
  };

  useEffect(() => () => {
    if (frame.current) clearInterval(frame.current);
  }, []);

  const start = () => {
    if (startedAt.current !== null) return;
    done.current = false;
    startedAt.current = Date.now();
    frame.current = setInterval(() => {
      if (startedAt.current === null) return;
      const ratio = Math.min(1, (Date.now() - startedAt.current) / holdMs);
      setProgress(ratio);
      if (ratio >= 1 && !done.current) {
        done.current = true;
        stop();
        onComplete();
      }
    }, 50);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) start();
    }
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key === " " || event.key === "Enter") stop();
  };

  return (
    <button
      type="button"
      aria-label="도움 요청, 3초 동안 누르세요"
      className="relative flex aspect-square w-full max-w-xs items-center justify-center rounded-pill bg-danger text-fg-on-fill select-none touch-none"
      onPointerDown={(event: PointerEvent) => {
        event.currentTarget.setPointerCapture?.(event.pointerId);
        start();
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onPointerLeave={stop}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onBlur={stop}
    >
      <svg className="absolute inset-0 h-full w-full -rotate-90" viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden="true">
        <circle cx={SIZE / 2} cy={SIZE / 2} r={RADIUS} fill="none" stroke="currentColor" strokeOpacity={0.3} strokeWidth={STROKE} />
        <circle
          cx={SIZE / 2}
          cy={SIZE / 2}
          r={RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth={STROKE}
          strokeLinecap="round"
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={CIRCUMFERENCE * (1 - progress)}
          data-testid="hold-progress"
        />
      </svg>
      <span className="text-huge font-bold">도움 요청</span>
    </button>
  );
}
