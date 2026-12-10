// 정기 작업의 한국 시간 계산 (이슈 #153). 한국은 서머타임이 없어 +9시간으로 셉니다.
// 배치 시각은 `report.daily_batch_time`(`HH:mm`, 한국 시간)입니다. 운영 시간 값(09:00, 18:00)은 쓰지 않습니다(`009`).

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** 한국 시간 날짜 `YYYY-MM-DD` */
export function kstDateOf(at: Date): string {
  return new Date(at.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/** `YYYY-MM-DD`에 날 수를 더한 날짜 */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** 한국 시간 날짜와 `HH:mm`이 가리키는 시각 */
export function kstInstant(date: string, time: string): Date {
  const match = BATCH_TIME.exec(time);
  if (!match) {
    throw new Error("시각은 HH:mm 형식이어야 합니다");
  }
  return new Date(Date.parse(`${date}T${match[1]}:${match[2]}:00Z`) - KST_OFFSET_MS);
}

/** 오늘(한국 시간)의 배치 시각이 지났는지 */
export function isPastDailyBatchTime(now: Date, batchTime: string): boolean {
  return now.getTime() >= kstInstant(kstDateOf(now), batchTime).getTime();
}

/** 다음 배치 시각까지 남은 밀리초. 오늘 시각이 지났으면 내일 시각까지입니다. */
export function msUntilNextDailyBatch(now: Date, batchTime: string): number {
  const today = kstDateOf(now);
  const todayAt = kstInstant(today, batchTime);
  const next = now.getTime() < todayAt.getTime() ? todayAt : kstInstant(addDays(today, 1), batchTime);
  return next.getTime() - now.getTime();
}
