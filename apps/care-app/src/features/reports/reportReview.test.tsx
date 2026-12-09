// 이슈 #378: 사회복지사 보고서 화면(SW-030)의 종합 상태 "활동" 칸에 코드 `NO_RECORD`가 그대로 보이지 않는지 확인합니다.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DailyReportContent } from "@ai-care/contracts";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("SW-030 종합 상태 활동 칸", () => {
  it("activity가 NO_RECORD인 일일 리포트를 열면 '기록 없음'이 보이고 NO_RECORD 글자는 화면에 없다", async () => {
    const harness = createHarness();
    renderApp("/", harness);
    fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-W01" } });
    fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "로그인" }));
    await waitFor(() => expect(screen.queryByLabelText("로그인 ID")).toBeNull());

    const original = harness.services.api.getReport.bind(harness.services.api);
    vi.spyOn(harness.services.api, "getReport").mockImplementation(async (id: string) => {
      const detail = await original(id);
      const content = detail.content as DailyReportContent | null;
      if (content === null) return detail;
      return { ...detail, content: { ...content, overallStatus: { ...content.overallStatus, activity: "NO_RECORD" } } };
    });

    await act(() => router.navigate!("/sw/reports/60000000-0000-4000-8000-000000000001"));
    const heading = await screen.findByRole("heading", { name: "종합 상태" });
    const card = heading.closest("section, div")!.parentElement!;
    const label = await within(card).findByText("활동");
    expect(label.parentElement!.textContent).toContain("기록 없음");
    expect(document.body.textContent).not.toContain("NO_RECORD");
  });
});
