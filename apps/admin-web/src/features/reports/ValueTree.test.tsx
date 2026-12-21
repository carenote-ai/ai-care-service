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
