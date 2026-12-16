// 안부확인 목록(CW-040)의 묶기와 줄 글자 (명세 05장 CW-040, 04 F-VLOG-08).
import type { VisitLogListItem } from "@ai-care/contracts";
import { CHOICE_LABELS, SOURCE_LABELS, STATUS_LABELS } from "../visitLog/labels.js";

type Record_ = Extract<VisitLogListItem, { kind: "RECORD" }>;
type Document_ = Extract<VisitLogListItem, { kind: "DOCUMENT" }>;

/**
 * "확인 필요"에 모이는 줄인지: 확인 전 기록, 읽는 중인 문서, 추출 실패 문서(`[제안]`).
 * 추출이 끝난 문서(`EXTRACTED`)는 기록(`DRAFT`)이 대신하므로 문서 줄은 여기에 넣지 않습니다.
 */
export function needsAttention(item: VisitLogListItem): boolean {
  if (item.kind === "RECORD") return item.status === "DRAFT";
  return item.status === "UPLOADED" || item.status === "EXTRACTING" || item.status === "FAILED";
}

export interface VisitLogGroups {
  /** 확인 필요. 받은 순서(서버가 확인 전을 위에 두고 최신순으로 줌)를 지킵니다. */
  attention: VisitLogListItem[];
  /** 그 밖의 기록. 받은 순서(방문일 최신순)를 지킵니다. */
  rest: VisitLogListItem[];
}

/** 받은 줄을 "확인 필요"와 나머지로 가릅니다. 쪽을 이어 받아도 같은 규칙입니다. */
export function groupVisitLogs(items: readonly VisitLogListItem[]): VisitLogGroups {
  const attention: VisitLogListItem[] = [];
  const rest: VisitLogListItem[] = [];
  for (const item of items) (needsAttention(item) ? attention : rest).push(item);
  return { attention, rest };
}

/** 줄 키 (기록·문서 ID는 서로 다른 표에서 오므로 종류를 붙입니다). */
export const itemKey = (item: VisitLogListItem): string => (item.kind === "RECORD" ? `r:${item.visitLogId}` : `d:${item.documentId}`);

const label = (field: keyof typeof CHOICE_LABELS, value: string | null): string | null => (value === null ? null : (CHOICE_LABELS[field]?.[value] ?? value));

/** 요약 아이콘 자리에 쓰는 글자: "건강 양호 · 식사 확인 · 복약 복용 · 정서 안정". 비어 있는 칸은 뺍니다. */
export function summaryText(item: Record_): string {
  const parts: Array<[string, string | null]> = [
    ["건강", label("health", item.summary.health)],
    ["식사", label("mealStatus", item.summary.mealStatus)],
    ["복약", label("medication", item.summary.medication)],
    ["정서", label("emotion", item.summary.emotion)],
  ];
  return parts.flatMap(([name, value]) => (value === null ? [] : [`${name} ${value}`])).join(" · ");
}

/** "2026-12-01" → "12월 1일" */
export function dayText(date: string): string {
  const [, month, day] = date.split("-");
  return `${Number(month)}월 ${Number(day)}일`;
}

export const statusText = (item: Record_): string => STATUS_LABELS[item.status] ?? item.status;
export const sourceText = (item: Record_): string => SOURCE_LABELS[item.source] ?? item.source;
export const typeText = (item: Record_): string | null => label("serviceType", item.serviceType);

/** 문서 줄의 상태 글자 */
export function documentStateText(item: Document_): string {
  if (item.status === "FAILED") return "추출 실패";
  return "읽는 중";
}
