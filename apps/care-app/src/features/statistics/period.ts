// 통계(`SW-040`) 기간 계산. 기간은 한국 시간 날짜 단위이고 서버에는 오프셋을 붙인 시각으로 보냅니다(`from` 이상, `to` 미만).

const KST_OFFSET_MS = 9 * 3600_000;
const DAY_MS = 86400_000;

export type PeriodPreset = "today" | "week" | "month" | "custom";

export const PERIOD_PRESETS: ReadonlyArray<{ key: PeriodPreset; label: string }> = [
  { key: "today", label: "오늘" },
  { key: "week", label: "최근 7일" },
  { key: "month", label: "최근 30일" },
  { key: "custom", label: "직접 고르기" },
];

/** 한국 시간 기준 날짜 `YYYY-MM-DD` */
export function kstDate(at: Date): string {
  return new Date(at.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
}

const addDays = (date: string, days: number) => kstDate(new Date(Date.parse(`${date}T00:00:00+09:00`) + days * DAY_MS));

/** 날짜 범위(양 끝 포함)를 서버 쿼리로 바꿉니다. 끝 날짜의 다음 날 0시가 `to`입니다. */
export function periodQuery(fromDate: string, toDate: string): { from: string; to: string } {
  return { from: `${fromDate}T00:00:00+09:00`, to: `${addDays(toDate, 1)}T00:00:00+09:00` };
}

/** 미리 정한 기간의 날짜 범위(오늘 포함) */
export function presetRange(preset: Exclude<PeriodPreset, "custom">, now: Date): { fromDate: string; toDate: string } {
  const today = kstDate(now);
  const days = preset === "today" ? 0 : preset === "week" ? 6 : 29;
  return { fromDate: addDays(today, -days), toDate: today };
}

/** 초를 "1시간 5분", "45초"처럼 읽기 쉽게 */
export function formatDuration(sec: number | null): string {
  if (sec === null) return "-";
  const total = Math.round(sec);
  if (total < 60) return `${total}초`;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return minutes > 0 ? `${hours}시간 ${minutes}분` : `${hours}시간`;
  return seconds > 0 ? `${minutes}분 ${seconds}초` : `${minutes}분`;
}

/** 0~1 비율을 "12.5%"로. 값이 없으면 "-" */
export function formatRatio(ratio: number | null): string {
  if (ratio === null) return "-";
  const percent = Math.round(ratio * 1000) / 10;
  return `${percent}%`;
}
