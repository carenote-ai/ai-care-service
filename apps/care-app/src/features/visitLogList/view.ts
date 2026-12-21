// 안부확인 목록(CW-040)의 묶기와 줄 글자 (명세 05장 CW-040, 04 F-VLOG-08).
import type { VisitLogListItem } from "@ai-care/contracts";
import { todayKst } from "../visitLog/form.js";
import { CHOICE_LABELS, STATUS_LABELS } from "../visitLog/labels.js";

type Record_ = Extract<VisitLogListItem, { kind: "RECORD" }>;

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

/** 평소 값. 이 값이 아니면 진하게 보입니다(명세 05장 CW-040). */
const USUAL_VALUES = new Set(["GOOD", "CONFIRMED", "TAKEN", "NOT_APPLICABLE", "STABLE"]);
/** 알림 대상 값. 빨강으로 보입니다. */
const ALERT_VALUES = new Set(["ABNORMAL", "CRISIS_MENTION"]);

export interface SummaryPart {
  name: string;
  value: string;
  tone: "usual" | "unusual" | "alert";
}

/** 요약 글자 한 줄의 칸들: "건강 양호 · 식사 확인 · 복약 복용 · 정서 안정". 비어 있는 칸은 뺍니다. */
export function summaryParts(item: Record_): SummaryPart[] {
  const fields = [
    ["건강", "health", item.summary.health],
    ["식사", "mealStatus", item.summary.mealStatus],
    ["복약", "medication", item.summary.medication],
    ["정서", "emotion", item.summary.emotion],
  ] as const;
  return fields.flatMap(([name, field, code]) =>
    code === null
      ? []
      : [{ name, value: label(field, code)!, tone: ALERT_VALUES.has(code) ? "alert" : USUAL_VALUES.has(code) ? "usual" : "unusual" }],
  );
}

/** DB 시각 칸이 주는 `10:05:00`에서 초를 떼어 다른 화면과 같이 `10:05`로 보입니다(#1035). 이미 `10:05`이거나 비면 그대로입니다. */
export function hhmm(time: string): string {
  return time.slice(0, 5);
}

/** "10:05~10:35 · 30분". 끝 시각이 없으면 시작 시각만, 끝이 시작보다 이르면 걸린 시간을 뺍니다. */
export function timeText(item: Record_): string {
  const { startTime, endTime } = item;
  if (!startTime) return "";
  if (!endTime) return startTime;
  const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  const spent = minutes(endTime) - minutes(startTime);
  return spent >= 0 ? `${startTime}~${endTime} · ${spent}분` : `${startTime}~${endTime}`;
}

/** "2026-12-01" → "12월 1일" */
export function dayText(date: string): string {
  const [, month, day] = date.split("-");
  return `${Number(month)}월 ${Number(day)}일`;
}

export interface VisitLogDay {
  day: string;
  label: string;
  items: VisitLogListItem[];
}

/** 기록을 방문일(문서는 만든 날)별로 묶습니다. 받은 순서를 지키고, 올해가 아니면 연도를 붙입니다. */
export function groupByDay(items: readonly VisitLogListItem[], now: Date): VisitLogDay[] {
  const today = todayKst(now);
  const days = new Map<string, VisitLogDay>();
  for (const item of items) {
    const day = item.kind === "RECORD" ? item.visitDate : todayKst(new Date(item.createdAt));
    let group = days.get(day);
    if (!group) {
      const year = day.slice(0, 4);
      const text = day === today ? "오늘" : `${year === today.slice(0, 4) ? "" : `${year}년 `}${dayText(day)}`;
      group = { day, label: text, items: [] };
      days.set(day, group);
    }
    group.items.push(item);
  }
  return [...days.values()];
}

export const statusText = (item: Record_): string => STATUS_LABELS[item.status] ?? item.status;
export const typeText = (item: Record_): string | null => label("serviceType", item.serviceType);

/**
 * "확인 필요" 줄의 제목, 둘째 줄, 오른쪽에 둘 할 일.
 * `canReview`는 확정할 수 있는 사람(생활지원사, 기록이면 작성자)인지입니다. 아니면 할 일을 시키지 않습니다.
 */
export function attentionText(item: VisitLogListItem, canReview: boolean): { title: string; note: string; action: string | null; waiting: boolean } {
  if (item.kind === "RECORD")
    return { title: canReview ? "추출 결과 확인" : "확인 전 기록", note: `${dayText(item.visitDate)} 기록`, action: canReview ? "확인하기" : "보기", waiting: false };
  if (item.status === "FAILED")
    return { title: "자동 추출에 실패했습니다", note: item.failReason ?? "글자를 읽지 못했습니다.", action: canReview ? "직접 입력" : null, waiting: false };
  return { title: "내용을 읽는 중입니다", note: "끝나면 알려 드립니다", action: "읽는 중", waiting: true };
}
