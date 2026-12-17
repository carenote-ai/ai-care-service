import type { DailyReportContent, IncidentReportContent } from "@ai-care/contracts";
import { LABELS, SKIPPED_KEYS, textOf } from "./delivery-render.js";
import type { GuardianDailyCopy, GuardianIncidentCopy } from "./delivery-copy.js";

// 색인할 보고서를 구성 항목별 글로 바꾸고 조각으로 나눕니다 (명세 08 F-CHAT-01 3번, 이슈 #165).
// 한 줄이 표의 한 행입니다. 조각은 행 경계에서 나누고, 한 행(긴 문장)이 최대 길이를 넘을 때만 글자 수로 겹쳐 나눕니다.

export interface ReportSection {
  /** 보고서 구성 항목 번호 */
  section: number;
  /** 한 줄이 한 행 */
  lines: string[];
}

/** 문장 작성 출처와 근거 ID는 검색 내용이 아닙니다. */
const INDEX_SKIPPED_KEYS = new Set([...SKIPPED_KEYS, "source", "basis"]);

const label = (key: string): string => LABELS[key] ?? key;
const isEmpty = (value: unknown): boolean => value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const entriesOf = (value: Record<string, unknown>) => Object.entries(value).filter(([key, child]) => !INDEX_SKIPPED_KEYS.has(key) && !isEmpty(child));

/** 값 하나를 한 줄로 */
function inline(value: unknown, field: string): string {
  if (Array.isArray(value)) return value.map((item) => inline(item, field)).join("; ");
  if (isRecord(value)) {
    const entries = entriesOf(value);
    // 출처를 함께 담은 문장(`{ text, source }`)은 문장만 적습니다.
    if (entries.length === 1 && entries[0]![0] === "text") return inline(entries[0]![1], field);
    return entries.map(([key, child]) => `${label(key)}: ${inline(child, key)}`).join(", ");
  }
  if (typeof value === "boolean") return value ? "예" : "아니오";
  return textOf(field, String(value)).replace(/\s*\n\s*/g, " ");
}

function linesOf(key: string, value: unknown): string[] {
  if (isEmpty(value)) return [];
  if (Array.isArray(value)) return [label(key), ...value.map((item) => inline(item, key))];
  if (isRecord(value) && !("text" in value)) {
    const lines = entriesOf(value).flatMap(([childKey, child]) => (Array.isArray(child) ? linesOf(childKey, child) : [`${label(childKey)}: ${inline(child, childKey)}`]));
    return lines.length === 0 ? [] : [label(key), ...lines];
  }
  return [`${label(key)}: ${inline(value, key)}`];
}

const sectionsOf = (parts: readonly (readonly [number, string, unknown])[]): ReportSection[] =>
  parts.map(([section, key, value]) => ({ section, lines: linesOf(key, value) })).filter((entry) => entry.lines.length > 0);

/** 일일 리포트 원본의 구성 0~8. `guardian`(보호자용 문장)은 보호자용 전달본에서 색인합니다. */
export function dailySections(content: DailyReportContent, review: { approvedByName: string; approvedAt: string }): ReportSection[] {
  return sectionsOf([
    [0, "header", content.header],
    [1, "summaryLine", content.summaryLine],
    [2, "overallStatus", content.overallStatus],
    [3, "activity", content.activity],
    [4, "visitLogs", content.visitLogs],
    [5, "anomalies", content.anomalies],
    [6, "incidents", content.incidents],
    [7, "recommendations", content.recommendations],
    [8, "review", review],
  ]);
}

/** 사건 보고서 원본의 구성 0~7 */
export function incidentSections(content: IncidentReportContent): ReportSection[] {
  return sectionsOf(
    (["summary", "agency", "recipient", "environment", "accident", "evidence", "judgement", "result"] as const).map((key, section) => [section, key, content[key]] as const),
  );
}

export function guardianDailySections(copy: GuardianDailyCopy): ReportSection[] {
  return sectionsOf([
    [0, "header", { name: copy.recipientName, when: copy.date }],
    [1, "summaryLine", copy.summaryLine],
    [2, "overallStatus", copy.overallStatus],
    [3, "activity", copy.activity],
    [4, "visitLogs", copy.visitLogs],
    [6, "incidents", copy.incidents],
    [7, "recommendations", copy.recommendations],
    [8, "agency", copy.agency],
  ]);
}

export function guardianIncidentSections(copy: GuardianIncidentCopy): ReportSection[] {
  return sectionsOf([
    [0, "summaryLine", copy.summaryLine],
    [1, "agency", copy.agency],
    [2, "recipient", { name: copy.recipientName }],
    [4, "accident", { occurredAt: copy.detectedAt, place: copy.place, handling: copy.handling, plan: copy.planSummary }],
  ]);
}

/** 긴 한 줄을 `overlap`자씩 겹쳐 자릅니다. */
function splitLong(line: string, max: number, overlap: number): string[] {
  const pieces: string[] = [];
  for (let start = 0; ; start += max - overlap) {
    pieces.push(line.slice(start, start + max));
    if (start + max >= line.length) return pieces;
  }
}

/** 행 경계에서 `max`자 이하로 나눕니다. 다음 조각은 앞 조각의 끝 행들(합쳐 `overlap`자 이하)로 시작합니다. */
export function chunkLines(lines: readonly string[], max: number, overlap: number): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let carried = 0;
  const length = (list: readonly string[]) => list.join("\n").length;
  const flush = () => {
    if (current.length > carried) chunks.push(current.join("\n"));
  };
  for (const line of lines) {
    if (line.length > max) {
      flush();
      chunks.push(...splitLong(line, max, overlap));
      current = [];
      carried = 0;
      continue;
    }
    if (current.length > 0 && length([...current, line]) > max) {
      flush();
      const tail: string[] = [];
      for (let i = current.length - 1; i >= 0 && length([current[i]!, ...tail]) <= overlap; i -= 1) tail.unshift(current[i]!);
      current = length([...tail, line]) > max ? [] : tail;
      carried = current.length;
    }
    current.push(line);
  }
  flush();
  return chunks;
}
