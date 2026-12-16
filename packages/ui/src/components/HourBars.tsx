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
};

/** 시간대별 값 막대(명세 05장 `ST-040` 활동 탭). 끊겨 있던 시간대는 회색 칸입니다. */
export function HourBars({ label, bars, span = 1 }: HourBarsProps) {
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
      <figcaption>
        <span>0시</span>
        <span>12시</span>
        <span>24시</span>
      </figcaption>
    </figure>
  );
}
