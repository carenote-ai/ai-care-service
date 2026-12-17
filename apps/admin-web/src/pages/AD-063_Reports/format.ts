import { formatKstDate } from "@ai-care/ui";

/** `2026-12-08` → `2026년 12월 8일`. 형식이 다르면 받은 그대로입니다. */
export function dateOnlyText(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  return match ? `${match[1]}년 ${Number(match[2])}월 ${Number(match[3])}일` : date;
}

/** 보고서의 "날짜" 칸. 일일 리포트는 대상 날짜, 사건 보고서는 대상 날짜가 없어 만든 날짜(한국 시간)입니다. */
export function reportDateText(report: { reportDate: string | null; createdAt: string }): string {
  return report.reportDate ? dateOnlyText(report.reportDate) : formatKstDate(report.createdAt);
}
