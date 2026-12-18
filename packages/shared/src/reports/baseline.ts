import type { DailyReportContent } from "@ai-care/contracts";

// 평소 대비 비교 (명세 04 F-RPT-11, 이슈 #189). 지난 `lying.baseline_days`일(그날 전날부터)의 같은 시간대(한국 시간 0~24시) 자세별 시간 평균을
// 그날과 견줍니다. 날짜마다의 자세별 시간은 #113이 저장한 1시간 묶음을 `summarizeActivity`로 센 값입니다(새로 집계하지 않음, `buildDailyReportContent`).
// 활동 요약 묶음이 있는 날이 `days`일보다 적으면 비교하지 않고 `null`("비교 자료 부족")입니다.
// 누움 시간이 평균의 `lying.baseline_ratio`배 이상이면 `LYING_DOUBLED`를 붙입니다(알림 없음). 평균 누움이 0분이면 배수를 잴 수 없어 붙이지 않고 `lyingRatio`는 0입니다.

export type ActivityBaseline = NonNullable<DailyReportContent["activity"]["baseline"]>;
type Posture = ActivityBaseline["postureMinutesAvg"];

export interface BaselineConfig {
  /** `lying.baseline_days` */
  days: number;
  /** `lying.baseline_ratio` */
  ratio: number;
}

export interface LyingDoubled {
  /** 그날 누움 시간 ÷ 평균 누움 시간(반올림 전) */
  ratio: number;
  threshold: number;
  days: number;
}

export interface BaselineResult {
  baseline: ActivityBaseline | null;
  /** 누움 시간이 평균의 기준 배수 이상일 때만 값이 있습니다. */
  lyingDoubled: LyingDoubled | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** 비교 기간의 날짜: 그날 전날부터 `days`일, 오래된 날짜부터. */
export function baselineDates(date: string, days: number): string[] {
  const base = new Date(`${date}T00:00:00Z`).getTime();
  return Array.from({ length: days }, (_, index) => new Date(base + (index - days) * DAY_MS).toISOString().slice(0, 10));
}

/** 소수 첫째 자리까지(평균 분, 배수). */
function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * `todayLyingMinutes`가 `null`이면(그날 활동 요약이 없음) 비교하지 않습니다.
 * `pastDays`는 비교 기간의 날짜마다 자세별 시간이고, 그날 활동 요약 묶음이 없으면 `null`입니다.
 */
export function compareWithBaseline(input: { todayLyingMinutes: number | null; pastDays: ReadonlyArray<Posture | null>; config: BaselineConfig }): BaselineResult {
  const { todayLyingMinutes, config } = input;
  const days = input.pastDays.filter((value): value is Posture => value !== null);
  if (todayLyingMinutes === null || days.length < config.days) {
    return { baseline: null, lyingDoubled: null };
  }
  const exact = (key: "standing" | "sitting" | "lying" | "absent") => days.reduce((sum, posture) => sum + posture[key], 0) / days.length;
  const lyingAvg = exact("lying");
  const ratio = lyingAvg === 0 ? null : todayLyingMinutes / lyingAvg;
  return {
    baseline: {
      days: days.length,
      postureMinutesAvg: { standing: round1(exact("standing")), sitting: round1(exact("sitting")), lying: round1(lyingAvg), absent: round1(exact("absent")) },
      // 반올림하면 1.95~1.99배가 "2배"로 보이는데 판정(2배 이상)은 붙지 않아 모순이므로, 이상 소견 문장처럼 소수 둘째 자리부터 버립니다.
      lyingRatio: ratio === null ? 0 : Math.floor(ratio * 10) / 10,
    },
    lyingDoubled: ratio !== null && ratio >= config.ratio ? { ratio, threshold: config.ratio, days: days.length } : null,
  };
}
