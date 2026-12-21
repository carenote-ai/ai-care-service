// 부재 기간 입력값 바꾸기(F-RCP-06, #194). 기간은 한국 시간으로 주고받습니다(06장 2-1).
// 입력 칸(`datetime-local`)은 오프셋이 없어 `+09:00`을 붙여 보냅니다. 기기 시간대가 달라도 한국 시간으로 읽습니다.

/** `2026-12-20T09:00` → `2026-12-20T09:00:00+09:00`. 모양이 다르면 `null`. */
export function kstFromLocalInput(value: string): string | null {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) ? `${value}:00+09:00` : null;
}

/** 서버 값(오프셋 있는 ISO 8601) → 입력 칸 값(`2026-12-20T09:00`, 한국 시간). */
export function localInputFromIso(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  return new Date(at.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 16);
}

export type AbsenceInputProblem = "startsAt" | "endsAt" | "order";

/** 저장 전에 화면에서 보는 것: 두 칸이 모두 있고 끝이 시작보다 뒤인지. 끝이 지금보다 앞선지는 서버가 DB 시각으로 봅니다. */
export function checkAbsenceInput(startsAt: string, endsAt: string): { body: { startsAt: string; endsAt: string } } | { problem: AbsenceInputProblem } {
  const start = kstFromLocalInput(startsAt);
  if (!start) return { problem: "startsAt" };
  const end = kstFromLocalInput(endsAt);
  if (!end) return { problem: "endsAt" };
  if (Date.parse(end) <= Date.parse(start)) return { problem: "order" };
  return { body: { startsAt: start, endsAt: end } };
}
