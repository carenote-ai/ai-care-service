// 이슈 #378: 사회복지사 보고서 화면(SW-030)의 종합 상태 "활동" 칸에 코드 `NO_RECORD`가 그대로 보이지 않는지 확인합니다.
// 이슈 #399: 낙상 의심 이벤트 카드는 `reportId`가 있는 사건 줄에만 "사건 보고서 보기" 링크를 둡니다.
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

const INCIDENT_REPORT_ID = "60000000-0000-4000-8000-000000000005";
const withIncident = (reportId: string | null): DailyReportContent["incidents"][number] => ({
  incidentId: "80000000-0000-4000-8000-000000000999",
  displayNo: "FALL-20261209-0099",
  type: "FALL",
  outcome: null,
  reportId,
});

async function openReportWithIncidents(incidents: DailyReportContent["incidents"]) {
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
    return content === null ? detail : { ...detail, content: { ...content, incidents } };
  });

  await act(() => router.navigate!("/sw/reports/60000000-0000-4000-8000-000000000001"));
  const heading = await screen.findByRole("heading", { name: "낙상 의심 이벤트" });
  return heading.closest("section, div")!.parentElement!;
}

describe("SW-030 낙상 의심 이벤트 카드의 사건 보고서 링크", () => {
  it("reportId가 있는 사건 줄에는 '사건 보고서 보기' 링크가 있고, 그 보고서 주소로 간다", async () => {
    const card = await openReportWithIncidents([withIncident(INCIDENT_REPORT_ID)]);
    const link = await within(card).findByRole("link", { name: "사건 보고서 보기" });
    expect(link.getAttribute("href")).toBe(`/sw/reports/${INCIDENT_REPORT_ID}`);
    expect(card.textContent).toContain("FALL-20261209-0099");
  });

  it("reportId가 null이면(사건 보고서를 아직 만들기 전) 링크 없이 사건 줄만 보인다", async () => {
    const card = await openReportWithIncidents([withIncident(null)]);
    expect(await within(card).findByText(/FALL-20261209-0099/)).toBeTruthy();
    expect(within(card).queryByRole("link")).toBeNull();
    expect(card.textContent).not.toContain("사건 보고서 보기");
  });

  it("사건이 둘이고 하나만 reportId가 있으면 링크는 그 줄에만 한 개 있다", async () => {
    const other = { ...withIncident(null), incidentId: "80000000-0000-4000-8000-000000000998", displayNo: "FALL-20261209-0098" };
    const card = await openReportWithIncidents([withIncident(INCIDENT_REPORT_ID), other]);
    const links = await within(card).findAllByRole("link", { name: "사건 보고서 보기" });
    expect(links).toHaveLength(1);
    const lineWithLink = links[0]!.closest("li")!;
    expect(lineWithLink.textContent).toContain("FALL-20261209-0099");
    expect(lineWithLink.textContent).not.toContain("FALL-20261209-0098");
  });

  it("누르면 그 보고서 화면으로 이동한다(사건 보고서 5번)", async () => {
    const card = await openReportWithIncidents([withIncident(INCIDENT_REPORT_ID)]);
    fireEvent.click(await within(card).findByRole("link", { name: "사건 보고서 보기" }));
    // mock의 5번 보고서는 사건 보고서(본문 없음)라서 보고서 검토 화면이 "본문을 만들고 있습니다"를 보인다.
    await waitFor(() => expect(screen.queryByRole("heading", { name: "낙상 의심 이벤트" })).toBeNull());
    expect(await screen.findByText("보고서 본문을 아직 만들고 있습니다.")).toBeTruthy();
  });
});
