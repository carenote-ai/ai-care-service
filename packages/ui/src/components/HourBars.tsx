export type HourBar = {
  hour: number;
  /** 0~1. 자료가 없으면 `null` */
  value: number | null;
  /** 참이면 회색 칸(기기가 끊겨 있던 시간대) */
  muted: boolean;
};

export type HourBarsProps = {
  /** 화면 읽기 이름 */
  label: string;
  bars: readonly HourBar[];
  /** 한 칸이 몇 시간인지. 1보다 크면 `hour`는 칸의 시작 시각입니다. */
  span?: number;
  /** 칸마다 아래에 붙이는 이름. 주면 "0시·12시·24시" 눈금 대신 보입니다. */
  captions?: readonly string[];
};

/** 시간대별 값 막대(명세 05장 `ST-040` 활동 탭). 끊겨 있던 시간대는 회색 칸입니다. */
export function HourBars({ label, bars, span = 1, captions }: HourBarsProps) {
  const when = (hour: number) => (span === 1 ? `${hour}시` : `${hour}~${hour + span}시`);
  return (
    <figure className="cn-hourbars" aria-label={label}>
      <ol>
        {bars.map(({ hour, value, muted }) => (
          <li key={hour} className={muted ? "muted" : undefined} data-muted={muted || undefined}>
            <span className="cn-hourbars-bar" style={{ height: `${Math.round((value ?? 0) * 100)}%` }} />
            <span className="sr-only">{`${when(hour)} ${value === null ? (muted ? "기기 끊김" : "자료 없음") : `활동량 ${Math.round(value * 100)}%${muted ? ", 기기 끊김 있음" : ""}`}`}</span>
          </li>
        ))}
      </ol>
      <figcaption className={captions ? "each" : undefined}>
        {(captions ?? ["0시", "12시", "24시"]).map((text) => (
          <span key={text}>{text}</span>
        ))}
      </figcaption>
    </figure>
  );
}
