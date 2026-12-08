// 이슈 #142 중간발표 범위 완료 조건을 화면에서 확인합니다 (mock 서버 연결).
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { renderApp, router } from "../../testing/renderApp.js";

afterEach(cleanup);

async function openReports(loginId = "TEST-W01") {
  const view = renderApp("/");
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: loginId === "TEST-W01" ? "대시보드" : "홈" });
  act(() => router.navigate!("/sw/reports"));
  return view;
}

const rowNames = () => screen.getAllByRole("link").filter((a) => a.getAttribute("href")?.startsWith("/sw/reports/"));

describe("SW-020 보고서 목록 (검토 대기)", () => {
  it("이상 소견 건이 위에 보이고 표시가 붙는다", async () => {
    await openReports();
    await screen.findByText("검토 대기 5건");
    const rows = rowNames();
    // 이상 소견 두 건(AI 생성 실패 포함)이 먼저, 일반 건이 뒤
    expect(rows[0]!.textContent).toContain("이상 소견");
    expect(rows[1]!.textContent).toContain("이상 소견");
    expect(rows[2]!.textContent).not.toContain("이상 소견");
    expect(within(rows[0]!).getByText("AI 생성 실패")).toBeTruthy();
    expect(screen.getByText("입력이 바뀜")).toBeTruthy();
    expect(screen.getByText("테스트")).toBeTruthy();
    // 이번 범위에는 탭·필터·체크 상자(일괄 승인)가 없다
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("생활지원사는 목록을 볼 수 없다(서버 403)", async () => {
    await openReports("TEST-S01");
    expect(await screen.findByText(/볼 수 없습니다|권한/)).toBeTruthy();
  });
});

describe("SW-030 보고서 검토", () => {
  async function openDetail(name: string) {
    const view = await openReports();
    await screen.findByText("검토 대기 5건");
    fireEvent.click(rowNames().find((a) => a.textContent?.includes(name))!);
    await screen.findByRole("heading", { name: "보고서 검토" });
    return view;
  }

  it("본문은 읽기 전용이라 고칠 수 있는 칸이 없다. 출처 표시와 모델 이름이 보인다", async () => {
    await openDetail("김○○");
    await screen.findByText("복약 누락 1건");
    expect(screen.queryAllByRole("textbox")).toHaveLength(0);
    expect(screen.getByText("생성 모델: mock-llm-1")).toBeTruthy();
    expect(screen.getAllByText("[AI]").length).toBeGreaterThan(0);
  });

  it("사건이 여러 건이면 위쪽 띠는 코드별 한 줄, 이상 징후는 사건마다 한 줄, 낙상 의심 이벤트 카드가 보인다", async () => {
    await openDetail("김○○");
    const band = await screen.findByRole("region", { name: "보고서 요약" });
    expect(within(band).getByText("당일 사건 7건")).toBeTruthy();
    expect(within(band).queryByText(/2026/)).toBeNull();
    const summary = screen.getByRole("heading", { name: "오늘의 한 줄 요약" }).closest("section")!;
    expect(within(summary).getByText(/2026/)).toBeTruthy();
    const anomalies = screen.getByRole("heading", { name: "이상 징후" }).closest("section")!;
    expect(within(anomalies).getAllByRole("listitem")).toHaveLength(8);
    expect(within(anomalies).getByText("14:57 낙상 의심 · 119 신고됨 · 담당자 무응답으로 자동 신고")).toBeTruthy();
    const events = screen.getByRole("heading", { name: "낙상 의심 이벤트" }).closest("section")!;
    expect(within(events).getAllByRole("listitem")).toHaveLength(7);
    expect(within(events).getByText("08:12 · FALL-20261209-0001 · 조치 완료 · 현장 대응 · 실제 낙상")).toBeTruthy();
    expect(within(events).getByText("18:45 · FALL-20261209-0007 · 진행 중 · 조치 전")).toBeTruthy();
  });

  it("AI 생성 실패 건은 위쪽 띠에 안내가 보인다", async () => {
    await openDetail("이○○");
    expect(await screen.findByText("AI 문장을 만들지 못했습니다. 수치와 표는 그대로 보입니다.")).toBeTruthy();
    expect(screen.getByText("생성 모델: 없음")).toBeTruthy();
  });

  it("승인 전에 확인 창이 뜨고, 승인하면 목록에서 그 보고서가 빠진다", async () => {
    const view = await openDetail("김○○");
    const server = view.harness.server;
    fireEvent.click(await screen.findByRole("button", { name: "승인" }));
    expect(await screen.findByText("이 보고서를 승인할까요?")).toBeTruthy();
    expect(server.reports.approvals).toHaveLength(0); // 확인 전에는 서버에 가지 않는다
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "승인" }));
    await screen.findByText("승인했습니다.");
    expect(server.reports.approvals).toHaveLength(1);
    await screen.findByText("검토 대기 4건");
    expect(rowNames()).toHaveLength(4);
    // 김○○의 일일 리포트는 빠지고 김○○의 사건 보고서만 남는다
    expect(rowNames().filter((a) => a.textContent?.includes("김○○")).map((a) => a.textContent)).toEqual([expect.stringContaining("사건 보고서")]);
  });

  it("취소하면 승인하지 않는다", async () => {
    const view = await openDetail("김○○");
    fireEvent.click(await screen.findByRole("button", { name: "승인" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(view.harness.server.reports.approvals).toHaveLength(0);
  });

  it("사건 보고서는 서버가 거부하고 그 문구가 보인다", async () => {
    await openReports();
    await screen.findByText("검토 대기 5건");
    // 사건 보고서는 목록(검토 대기)에 있다
    fireEvent.click(rowNames().find((a) => a.textContent?.includes("사건 보고서"))!);
    fireEvent.click(await screen.findByRole("button", { name: "승인" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "승인" }));
    expect(await screen.findByText("결과 분류를 먼저 입력해 주세요.")).toBeTruthy();
  });
});
