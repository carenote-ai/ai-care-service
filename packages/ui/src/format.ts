/**
 * 날짜·시각 표시. 서버는 오프셋을 붙인 ISO 8601로 주고, 화면은 항상 한국 시간(KST)으로 보입니다 (규약 3-1, 명세 01장 10).
 * 기기의 시간대 설정과 상관없이 같은 값을 보이려고 시간대를 `Asia/Seoul`로 못 박습니다.
 */

const KST = "Asia/Seoul";

function parts(iso: string, options: Intl.DateTimeFormatOptions): Record<string, string> | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const out: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat("ko-KR", { timeZone: KST, hourCycle: "h23", ...options }).formatToParts(date)) {
    out[p.type] = p.value;
  }
  return out;
}

/** `2026-12-08T05:32:00Z` → `2026년 12월 8일 14:32`. 잘못된 값이면 `-`. */
export function formatKstDateTime(iso: string): string {
  const p = parts(iso, { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return p ? `${p.year}년 ${p.month}월 ${p.day}일 ${p.hour}:${p.minute}` : "-";
}

/**
 * 좁은 칸용 짧은 날짜·시각: 오늘이면 `14:32`, 올해면 `12/8 14:32`, 다른 해는 `formatKstDateTime`과 같음. 잘못된 값이면 `-`.
 * `now`는 비교할 지금 시각(밀리초), 기본은 기기 시계.
 */
export function formatKstShortDateTime(iso: string, now: number = Date.now()): string {
  const p = parts(iso, { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const n = parts(new Date(now).toISOString(), { year: "numeric", month: "numeric", day: "numeric" });
  if (!p || !n) return "-";
  if (p.year !== n.year) return `${p.year}년 ${p.month}월 ${p.day}일 ${p.hour}:${p.minute}`;
  if (p.month === n.month && p.day === n.day) return `${p.hour}:${p.minute}`;
  return `${p.month}/${p.day} ${p.hour}:${p.minute}`;
}

/** `2026년 12월 8일`. 잘못된 값이면 `-`. */
export function formatKstDate(iso: string): string {
  const p = parts(iso, { year: "numeric", month: "numeric", day: "numeric" });
  return p ? `${p.year}년 ${p.month}월 ${p.day}일` : "-";
}

/** `14:32`. 잘못된 값이면 `-`. */
export function formatKstTime(iso: string): string {
  const p = parts(iso, { hour: "2-digit", minute: "2-digit" });
  return p ? `${p.hour}:${p.minute}` : "-";
}
