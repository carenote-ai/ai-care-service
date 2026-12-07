import type { AuditEntryInput, AuditLog } from "./log.js";
import { parseFallbackLine } from "./fallback.js";

// 비상 기록을 감사 로그로 옮깁니다(명세 02 F-OPS-05, 이슈 #81 할 일 6번). 운영팀이 서버 로그를 받아 14일 안에 실행합니다.
// - `occurred_at`은 본 시각 그대로 두고, "늦게 기록됨"과 옮긴 시각은 `detail`에 들어갑니다.
// - `event_id`가 같은 줄이 이미 있으면(저장이 늦게나마 됐거나 이미 옮겼으면) 저장하지 않으므로 몇 번을 돌려도 한 줄입니다.

export interface FallbackImportSummary {
  /** 읽은 비상 기록 줄 수(형식이 틀린 줄 포함) */
  fallbackLines: number;
  /** 감사 로그에 새로 넣은 줄 수 */
  inserted: number;
  /** 같은 `event_id`가 이미 있어 넣지 않은 줄 수 */
  duplicates: number;
  /** 형식이 틀려 옮기지 못한 줄. 값은 담지 않고 줄 번호와 틀린 칸만 알려 줍니다. */
  invalid: { line: number; reason: string }[];
}

export async function importFallbackLines(lines: Iterable<string>, audit: AuditLog): Promise<FallbackImportSummary> {
  const entries: AuditEntryInput[] = [];
  const invalid: FallbackImportSummary["invalid"] = [];
  let lineNo = 0;
  for (const line of lines) {
    lineNo += 1;
    const parsed = parseFallbackLine(line);
    if (parsed.kind === "entry") {
      entries.push(parsed.entry);
    } else if (parsed.kind === "invalid") {
      invalid.push({ line: lineNo, reason: parsed.reason });
    }
  }
  // 한 번에 넣습니다. 중간에 실패하면 하나도 넣지 않으므로 같은 파일로 다시 실행하면 됩니다.
  const results = await audit.recordMany(entries);
  const inserted = results.filter((r) => r.inserted).length;
  return {
    fallbackLines: entries.length + invalid.length,
    inserted,
    duplicates: results.length - inserted,
    invalid,
  };
}
