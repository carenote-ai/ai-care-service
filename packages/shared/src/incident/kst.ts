// 한국 시간(Asia/Seoul) 날짜·시각 문자열. 사건 표시 번호와 알림 문구에 씁니다. DB에는 UTC로 저장합니다(공통 규약 9).

const parts = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function kstParts(at: Date): Record<"year" | "month" | "day" | "hour" | "minute", string> {
  const out = { year: "", month: "", day: "", hour: "", minute: "" };
  for (const part of parts.formatToParts(at)) {
    if (part.type in out) {
      out[part.type as keyof typeof out] = part.value;
    }
  }
  return out;
}

/** 한국 시간 날짜 `YYYYMMDD`. */
export function kstDateKey(at: Date): string {
  const p = kstParts(at);
  return `${p.year}${p.month}${p.day}`;
}

/** 한국 시간 `HH:mm`. 알림 문구의 {시각}에 씁니다. */
export function kstTimeLabel(at: Date): string {
  const p = kstParts(at);
  return `${p.hour}:${p.minute}`;
}

/** 한국 날짜 기준 만 나이. `birthDate`는 `YYYY-MM-DD`입니다. */
export function kstAge(birthDate: string, at: Date): number {
  const today = kstDateKey(at);
  const born = birthDate.replaceAll("-", "");
  const age = Number(today.slice(0, 4)) - Number(born.slice(0, 4)) - (today.slice(4) < born.slice(4) ? 1 : 0);
  return Math.max(0, age);
}
