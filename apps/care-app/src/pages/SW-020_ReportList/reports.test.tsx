// 이슈 #142 중간발표 범위 완료 조건을 화면에서 확인합니다 (mock 서버 연결).
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { INCIDENT_SCENARIOS } from "../../mocks/incidentScenarios.js";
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
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["검토 대기", "반려됨", "승인·전달 완료", "전달 실패"]);
    expect(screen.getByText("생성 중 1건")).toBeTruthy();
    // 일괄 승인 버튼은 늘 보이고, 누르기 전에는 체크 상자가 없다. 누르면 고를 수 있는 줄이 모두 골라진다.
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "일괄 승인" }));
    expect(screen.getByRole("button", { name: "2건 일괄 승인" })).toBeTruthy();
    expect(screen.getAllByRole("checkbox").every((box) => (box as HTMLInputElement).checked)).toBe(true);
    // 이상 소견 건(김○○·이○○)과 사건 보고서에는 체크 상자가 없다
    expect(screen.getAllByRole("checkbox")).toHaveLength(2);
    for (const row of rows) {
      const li = row.closest("li")!;
      const excluded = row.textContent!.includes("이상 소견") || row.textContent!.includes("사건 보고서");
      expect(within(li).queryByRole("checkbox") === null).toBe(excluded);
    }
  });

  it("일괄 승인 뒤 건별 성공·실패가 보인다", async () => {
    const view = await openReports();
    await screen.findByText("검토 대기 5건");
    fireEvent.click(screen.getByRole("button", { name: "일괄 승인" }));
    view.harness.server.reports.rejectNextApproval("REPORT_STATUS_CONFLICT");
    fireEvent.click(screen.getByRole("button", { name: "2건 일괄 승인" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "승인하고 전달" }));
    const results = await within(await screen.findByRole("dialog", { name: "일괄 승인 결과" })).findAllByRole("listitem");
    // 두 번째 건은 "입력이 바뀜"이 켜져 있어 서버가 그 건만 거부한다(#972).
    expect(results.map((r) => r.textContent)).toEqual([expect.stringContaining("승인하지 못함: 지금 상태에서는"), expect.stringContaining("승인하지 못함: 보고서를 만든 뒤 그날의 안부확인이 바뀌었습니다. 다시 생성한 뒤 승인해 주세요.")]);
  });

  it("\"입력이 바뀜\" 건을 일괄 승인에 넣으면 그 건만 다시 생성 안내와 함께 거부되고 나머지는 승인된다 (이슈 972)", async () => {
    await openReports();
    await screen.findByText("검토 대기 5건");
    fireEvent.click(screen.getByRole("button", { name: "일괄 승인" }));
    fireEvent.click(screen.getByRole("button", { name: "2건 일괄 승인" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "승인하고 전달" }));
    const results = await within(await screen.findByRole("dialog", { name: "일괄 승인 결과" })).findAllByRole("listitem");
    expect(results.map((r) => r.textContent)).toEqual([expect.stringMatching(/승인$/), expect.stringContaining("다시 생성한 뒤 승인해 주세요.")]);
  });

  it("탭과 종류 거르기를 바꾸면 그 상태의 보고서를 받는다", async () => {
    await openReports();
    await screen.findByText("검토 대기 5건");
    fireEvent.click(screen.getByRole("tab", { name: "승인·전달 완료" }));
    await screen.findByText("승인·전달 완료 1건");
    fireEvent.click(screen.getByRole("button", { name: "종류" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "사건 보고서" }));
    await screen.findByText("보고서가 없습니다.");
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

  it("누르기 전에는 입력 칸이 없다. 출처 표시와 모델 이름이 보인다", async () => {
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

  it("승인 전에 확인 창이 뜨고, 승인하면 전달 현황으로 가며 목록에서 그 보고서가 빠진다", async () => {
    const view = await openDetail("김○○");
    const server = view.harness.server;
    fireEvent.click(await screen.findByRole("button", { name: "승인" }));
    expect(await screen.findByText("이 보고서를 승인할까요?")).toBeTruthy();
    expect(server.reports.approvals).toHaveLength(0); // 확인 전에는 서버에 가지 않는다
    expect(await screen.findByText("받는 곳: 기관 agency@example.test, 보호자 2명")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "승인하고 전달" }));
    // 승인하면 전달 현황(SW-033)으로 간다(명세 05장 흐름 5). 뒤로 가면 보고서 목록이다.
    await screen.findByRole("heading", { name: "전달 현황" }, { timeout: 4000 });
    await screen.findByText("승인했습니다.");
    expect(server.reports.approvals).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "뒤로" }));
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

  it("LLM 문장은 눌러서 고쳐 저장하고, 코드 수치에는 고치기가 없다", async () => {
    await openDetail("홍○○");
    fireEvent.click(await screen.findByRole("button", { name: "한 줄 요약 고치기" }));
    fireEvent.change(screen.getByRole("textbox", { name: "한 줄 요약" }), { target: { value: "고친 문장입니다." } });
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    await screen.findByText("고친 문장입니다.", { selector: "p" });
    for (const title of ["종합 상태", "활동 요약", "대상자와 날짜"]) {
      expect(within(screen.getByRole("heading", { name: title }).closest("section")!).queryByRole("button")).toBeNull();
    }
  });

  it("다른 사람이 먼저 고쳤으면 안내와 새로 불러오기가 보인다", async () => {
    const view = await openDetail("홍○○");
    fireEvent.click(await screen.findByRole("button", { name: "한 줄 요약 고치기" }));
    // 화면이 읽은 뒤 다른 사람이 고친 상태
    view.harness.server.reports.bumpVersion("60000000-0000-4000-8000-000000000001");
    fireEvent.change(screen.getByRole("textbox", { name: "한 줄 요약" }), { target: { value: "늦은 수정" } });
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("다른 사람이 먼저 수정했습니다")).toBeTruthy();
    expect(screen.getByRole("button", { name: "새로 불러오기" })).toBeTruthy();
  });

  it("사건 보고서는 결과 분류가 없으면 승인이 꺼지고 안내가 보인다", async () => {
    await openDetail("사건 보고서");
    expect(await screen.findByText("결과 분류가 필요합니다")).toBeTruthy();
    expect((screen.getByRole("button", { name: "승인" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("사건 보고서는 두 전달본을 모두 열어야 승인이 켜지고, 고치면 다시 꺼진다", async () => {
    const view = await openReports();
    await screen.findByText("검토 대기 5건");
    const { server } = view.harness;
    const incident = server.incidents.create({ ...INCIDENT_SCENARIOS.record, silent: true, outcome: "REAL_FALL" });
    server.reports.linkIncident("60000000-0000-4000-8000-000000000005", incident.id);
    fireEvent.click(rowNames().find((a) => a.textContent?.includes("사건 보고서"))!);
    const approve = () => screen.getByRole("button", { name: "승인" }) as HTMLButtonElement;
    expect(await screen.findByText("실제 낙상")).toBeTruthy();
    expect(approve().disabled).toBe(true);
    for (const name of ["기관용 미리 보기", "보호자용 미리 보기"]) {
      fireEvent.click(screen.getByRole("button", { name }));
      const dialog = await screen.findByRole("dialog");
      await within(dialog).findByText(/^받는 곳:/);
      // 전달본에는 결과 분류가 없다
      expect(within(dialog).queryByRole("heading", { name: "결과 분류" })).toBeNull();
      if (name === "보호자용 미리 보기") expect(within(dialog).getByText("보호자용에서 뺀 항목")).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "닫기" }));
    }
    await waitFor(() => expect(approve().disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "원인 고치기" }));
    fireEvent.change(screen.getByRole("textbox", { name: "원인" }), { target: { value: "문턱에 걸림" } });
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    await screen.findByText("문턱에 걸림", { selector: "p" });
    expect(approve().disabled).toBe(true);
  });
});
