// 이슈 #145: 보호자 보고서 목록(GD-030)·보기(GD-031)를 mock 서버와 연결해 확인합니다.
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { mockGuardianRecipients } from "../../mocks/fixtures.js";
import { createHarness, renderApp } from "../../testing/renderApp.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

/** 어르신 목록과 보고서 목록 응답을 바꿔 끼웁니다. */
function harnessWith(elders: unknown, reports: unknown, reportCursor: string | null = null) {
  const base = createHarness();
  const fetchImpl: typeof fetch = async (input, init) => {
    const req = new Request(input instanceof Request ? input : new URL(String(input), "http://mock.local"), init);
    const path = new URL(req.url).pathname;
    const data = path.endsWith("/recipients") ? elders : path.endsWith("/reports") ? reports : null;
    if (req.method === "GET" && data) return new Response(JSON.stringify({ data, meta: { nextCursor: path.endsWith("/reports") ? reportCursor : null, traceId: "t" } }), { status: 200 });
    return base.server.fetch(input, init);
  };
  return createHarness({ server: base.server, cookieJar: base.cookieJar, fetch: fetchImpl });
}

async function openReports(harness = createHarness()) {
  const view = renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-G01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "보호자 홈" });
  fireEvent.click(screen.getByRole("button", { name: "보고서" }));
  return view;
}

describe("GD-030·GD-031 보호자 보고서", () => {
  it("새 글 표시가 붙은 테스트 보고서를 열면 전달본이 보이고, 돌아오면 표시가 사라진다", async () => {
    await openReports();
    const row = await screen.findByRole("link", { name: /건강하게 지내셨습니다/ });
    expect(row.textContent).toContain("[테스트]");
    expect(row.textContent).toContain("새 글");

    fireEvent.click(row);
    expect(await screen.findByText("물을 자주 드시게 해 주세요.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /02-000-0000 전화 걸기/ }).getAttribute("href")).toBe("tel:02-000-0000");
    expect(screen.getByText("[테스트] 시험용 보고서입니다.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /뒤로/ }));
    await waitFor(() => expect(screen.getByRole("link", { name: /건강하게 지내셨습니다/ }).textContent).not.toContain("새 글"));
  });

  it("달별로 묶고, 어르신이 여러 명이면 어르신 필터로 거른다", async () => {
    const [first] = mockGuardianRecipients();
    const second = { ...first!, id: "10000000-0000-4000-8000-000000000002", name: "김○○" };
    const item = (n: number, date: string, elder: { id: string; name: string }) => ({
      id: `20000000-0000-4000-8000-00000000000${n}`,
      type: "DAILY",
      date,
      summaryLine: `${n}번 요약`,
      recipient: { id: elder.id, name: elder.name },
      isTest: false,
      isNew: false,
    });
    await openReports(harnessWith([first, second], [item(1, "2026-12-02", first!), item(2, "2026-11-30", second)]));

    await screen.findByRole("heading", { name: "2026년 12월" });
    expect(screen.getByRole("heading", { name: "2026년 11월" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "어르신" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "김○○ 님" }));
    expect(screen.queryByText("1번 요약")).toBeNull();
    expect(screen.getByText("2번 요약")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "2026년 12월" })).toBeNull();
  });

  it("보고서 보기 아래의 '이 보고서에 질문'으로 그 보고서 범위의 질문 창이 열리고, 떠 있는 질문 버튼은 없다", async () => {
    await openReports();
    fireEvent.click(await screen.findByRole("link", { name: /건강하게 지내셨습니다/ }));
    const ask = await screen.findByRole("button", { name: "이 보고서에 질문" });
    expect(screen.queryByRole("button", { name: "질문" })).toBeNull();
    fireEvent.click(ask);
    expect((await screen.findByRole("combobox", { name: "범위" }) as HTMLSelectElement).selectedOptions[0]?.textContent).toMatch(/^보고서 \(/);
  });

  it("거른 결과가 없고 안 받은 쪽이 있으면 없다고 단정하지 않는다", async () => {
    const [first] = mockGuardianRecipients();
    const second = { ...first!, id: "10000000-0000-4000-8000-000000000002", name: "김○○" };
    const report = {
      id: "20000000-0000-4000-8000-000000000001",
      type: "DAILY",
      date: "2026-12-02",
      summaryLine: "1번 요약",
      recipient: { id: first!.id, name: first!.name },
      isTest: false,
      isNew: false,
    };
    await openReports(harnessWith([first, second], [report], "next"));
    await screen.findByText("1번 요약");
    fireEvent.click(screen.getByRole("button", { name: "어르신" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "김○○ 님" }));
    expect(screen.getByText("불러온 보고서 중에는 없습니다. 더 보기를 눌러 주세요.")).toBeTruthy();
  });
});
