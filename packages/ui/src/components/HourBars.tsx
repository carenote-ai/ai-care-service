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
};

/** 시간대별 값 막대 24칸(명세 05장 `ST-040` 활동 탭). 끊겨 있던 시간대는 회색 칸입니다. */
export function HourBars({ label, bars }: HourBarsProps) {
  return (
    <figure className="cn-hourbars" aria-label={label}>
      <ol>
        {bars.map(({ hour, value, muted }) => (
          <li key={hour} className={muted ? "muted" : undefined} data-muted={muted || undefined}>
            <span className="cn-hourbars-bar" style={{ height: `${Math.round((value ?? 0) * 100)}%` }} />
            <span className="sr-only">{`${hour}시 ${value === null ? (muted ? "기기 끊김" : "자료 없음") : `활동량 ${Math.round(value * 100)}%${muted ? ", 기기 끊김 있음" : ""}`}`}</span>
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
