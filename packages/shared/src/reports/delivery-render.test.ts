import { describe, expect, it } from "vitest";
import { renderAgencyReportHtml } from "./delivery-render.js";

// 이슈 968: 활동 요약 묶음이 없는 날의 `postureMinutes`(null)를 기관 전달 사본에서 "기록 없음"으로 보입니다.
const html = (activity: Record<string, unknown>) => renderAgencyReportHtml({ title: "일일 리포트", isTest: false, copy: { activity } });

describe("기관 전달 사본 활동 요약 postureMinutes", () => {
  it("null이면 '기록 없음'이다", () => {
    const out = html({ postureMinutes: null, hourly: [] });
    expect(out).toContain("<th>자세별 시간(분)</th><td>기록 없음</td>");
  });

  it("0을 포함한 숫자면 분이 보인다", () => {
    const out = html({ postureMinutes: { standing: 0, sitting: 60, lying: 0, absent: 0 } });
    expect(out).toContain("<th>앉음</th><td>60</td>");
    expect(out).toContain("<th>서 있음</th><td>0</td>");
    expect(out).not.toContain("기록 없음");
  });

  it("다른 칸의 null은 '-'로 그대로 보인다", () => {
    const out = html({ postureMinutes: null, baseline: null });
    expect(out).toContain("<th>평소 대비</th><td>-</td>");
  });
});
