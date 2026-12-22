import type { VisitLogListItem } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { activeFilterCount, DEFAULT_FILTERS, periodFrom, toListQuery } from "./filters.js";
import { dayText, groupByDay, groupVisitLogs, needsAttention, summaryParts, timeText, hhmm } from "./view.js";

const RID = "00000000-0000-4000-8000-000000000002";
const at = "2026-12-01T10:40:00+09:00";

const record = (id: string, over: Partial<Extract<VisitLogListItem, { kind: "RECORD" }>> = {}): VisitLogListItem => ({
  kind: "RECORD",
  visitLogId: `00000000-0000-4000-8000-00000000010${id}`,
  recipient: { id: RID, name: "홍○○" },
  status: "CONFIRMED",
  source: "FORM",
  documentId: null,
  visitDate: "2026-12-01",
  startTime: "10:05",
  endTime: "10:40",
  serviceType: "VISIT",
  summary: { health: "GOOD", mealStatus: "CONFIRMED", medication: "TAKEN", emotion: "STABLE" },
  isMine: true,
  confirmedAt: at,
  createdAt: at,
  ...over,
});

/** 문서 줄의 고정 자료(#152가 서버에서 줄 모양) */
const document = (id: string, status: "UPLOADED" | "EXTRACTING" | "EXTRACTED" | "FAILED"): VisitLogListItem => ({
  kind: "DOCUMENT",
  documentId: `00000000-0000-4000-8000-00000000020${id}`,
  recipient: { id: RID, name: "홍○○" },
  status,
  failReason: status === "FAILED" ? "글자를 읽지 못했습니다." : null,
  createdAt: at,
});

describe("확인 필요 묶기", () => {
  it("확인 전 기록, 읽는 중인 문서, 추출 실패 문서가 확인 필요에 모인다", () => {
    const items = [
      document("1", "FAILED"),
      record("1", { status: "DRAFT", source: "PDF" }),
      document("2", "EXTRACTING"),
      document("3", "UPLOADED"),
      record("2"),
      record("3", { visitDate: "2026-11-30" }),
    ];
    const { attention, rest } = groupVisitLogs(items);
    expect(attention).toHaveLength(4);
    expect(attention.map((i) => i.kind)).toEqual(["DOCUMENT", "RECORD", "DOCUMENT", "DOCUMENT"]);
    expect(rest.map((i) => (i.kind === "RECORD" ? i.visitDate : ""))).toEqual(["2026-12-01", "2026-11-30"]);
  });

  it("추출이 끝난 문서는 기록(확인 전)이 대신하므로 확인 필요에 넣지 않는다", () => {
    expect(needsAttention(document("1", "EXTRACTED"))).toBe(false);
  });

  it("확정·교체됨·취소됨 기록은 확인 필요가 아니다", () => {
    for (const status of ["CONFIRMED", "SUPERSEDED", "CANCELLED"] as const) expect(needsAttention(record("1", { status }))).toBe(false);
  });

  it("받은 순서를 바꾸지 않는다", () => {
    const a = record("1", { status: "DRAFT" });
    const b = record("2", { status: "DRAFT" });
    expect(groupVisitLogs([a, b]).attention).toEqual([a, b]);
  });
});

describe("줄 글자", () => {
  type Rec = Extract<VisitLogListItem, { kind: "RECORD" }>;
  it("요약은 비어 있는 칸을 빼고, 평소와 다른 값과 알림 대상 값을 가른다", () => {
    const item = record("1", { summary: { health: "ABNORMAL", mealStatus: null, medication: "MISSED", emotion: "STABLE" } }) as Rec;
    expect(summaryParts(item)).toEqual([
      { name: "건강", value: "이상", tone: "alert" },
      { name: "복약", value: "누락", tone: "unusual" },
      { name: "정서", value: "안정", tone: "usual" },
    ]);
  });
  it("시간은 시작~끝과 걸린 분", () => {
    expect(timeText(record("1") as Rec)).toBe("10:05~10:40 · 35분");
    expect(timeText(record("1", { endTime: null }) as Rec)).toBe("10:05");
    expect(timeText(record("1", { startTime: null }) as Rec)).toBe("");
    expect(hhmm("10:05:00")).toBe("10:05");
    expect(hhmm("10:05")).toBe("10:05");
  });
  it("날짜별로 묶고 오늘과 지난 해를 구별한다", () => {
    const items = [record("1"), record("2"), record("3", { visitDate: "2026-11-30" }), record("4", { visitDate: "2025-12-31" })];
    const days = groupByDay(items, new Date("2026-12-01T03:00:00Z"));
    expect(days.map((d) => [d.label, d.items.length])).toEqual([
      ["오늘", 2],
      ["11월 30일", 1],
      ["2025년 12월 31일", 1],
    ]);
  });
  it("날짜는 월 일", () => {
    expect(dayText("2026-12-01")).toBe("12월 1일");
  });
});

describe("거르기 → 쿼리", () => {
  const now = new Date("2026-12-08T05:00:00Z"); // KST 12/08 14:00
  it("기본은 쿼리가 비어 있다", () => {
    expect(toListQuery(DEFAULT_FILTERS, now)).toEqual({});
    expect(activeFilterCount(DEFAULT_FILTERS)).toBe(0);
  });
  it("상태·입력 경로·대상자·기간을 쿼리로 바꾼다", () => {
    const query = toListQuery({ status: "CANCELLED", source: "PDF", period: "WEEK", recipientId: RID }, now);
    expect(query).toEqual({ status: "CANCELLED", source: "PDF", from: "2026-12-02", recipientId: RID });
  });
  it("기간의 시작일은 한국 날짜 기준으로 오늘을 포함해 센다", () => {
    expect(periodFrom("TODAY", now)).toBe("2026-12-08");
    expect(periodFrom("MONTH", now)).toBe("2026-11-09");
    expect(periodFrom("ALL", now)).toBeUndefined();
  });
});
