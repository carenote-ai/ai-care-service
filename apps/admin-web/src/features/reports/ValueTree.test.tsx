import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ValueTree } from "./ValueTree";

afterEach(cleanup);

// 이슈 968: 활동 요약 묶음이 없는 날의 `postureMinutes`(null)를 "기록 없음"으로 보입니다.
describe("ValueTree 활동 요약 postureMinutes", () => {
  it("null이면 '기록 없음'이다", () => {
    render(<ValueTree label="본문" sections={{ activity: { postureMinutes: null, hourly: [] } }} />);
    const dt = screen.getByText("자세별 시간(분)");
    expect(dt.nextElementSibling!.textContent).toBe("기록 없음");
  });

  it("0을 포함한 숫자면 분이 보인다", () => {
    render(<ValueTree label="본문" sections={{ activity: { postureMinutes: { standing: 0, sitting: 60, lying: 0, absent: 0 } } }} />);
    const dt = screen.getByText("앉아 있음");
    expect(dt.nextElementSibling!.textContent).toBe("60");
    expect(screen.queryByText("기록 없음")).toBeNull();
  });

  it("다른 칸의 null은 '-'로 그대로 보인다", () => {
    render(<ValueTree label="본문" sections={{ activity: { postureMinutes: null, baseline: null } }} />);
    expect(screen.getByText("baseline").nextElementSibling!.textContent).toBe("-");
  });
});

// 이슈 1147: 사건 보고서를 펼치면 칸 이름이 영어(how, score, closedAt 등)로 보이던 것
describe("ValueTree 펼친 구성의 이름표", () => {
  it("사건 보고서의 요약·감지 근거·처리 결과 칸 이름을 한글로 보인다", () => {
    render(
      <ValueTree
        label="펼친 민감 항목"
        sections={{
          summary: { who: "가상대상자01", when: "2026-12-21 12:14", where: "거실", what: "낙상 의심", how: "담당자 조치", why: "확인 전" },
          accident: { plan: { text: "다음 방문 때 확인합니다.", source: "AI" } },
          evidence: { score: "의심 점수 82", verification: "서버 재계산 일치", features: ["엉덩이 하강 속도"], devices: ["거실"] },
          result: { outcome: "오탐", falseAlarmReason: "앉음", testMark: "테스트 사건", closedBy: "가상지원사A (방문)", closedAt: "2026-12-21 12:15" },
        }}
      />,
    );
    const names = [...screen.getByLabelText("펼친 민감 항목").querySelectorAll("dt")].map((dt) => dt.textContent);
    expect(names.filter((name) => /[A-Za-z]/.test(name ?? ""))).toEqual([]);
    expect(names).toContain("향후 계획");
  });

  it("이상 소견이 가리키는 기록의 종류를 한글로 보인다", () => {
    render(<ValueTree label="본문" sections={{ anomalies: [{ refType: "INCIDENT" }, { refType: "VISIT_LOG" }] }} />);
    expect(screen.getAllByText("근거 종류").map((dt) => dt.nextElementSibling!.textContent)).toEqual(["사건", "안부확인"]);
  });
});
