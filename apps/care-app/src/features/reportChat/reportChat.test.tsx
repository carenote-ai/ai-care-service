// 이슈 #689: 공통 챗봇 시트(CM-070). 떠 있는 "질문" 버튼, 화면별 범위, 상태 문구, 긴급 창.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatAnswer } from "@ai-care/contracts";
import { ApiError } from "../../api/index.js";
import { INCIDENT_SCENARIOS } from "../../mocks/incidentScenarios.js";
import { MemoryRouter } from "react-router-dom";
import { SessionProvider } from "../../session/SessionProvider.js";
import { CHAT_HISTORY_MAX_TURNS, useChatHistory } from "./chatHistory.js";
import { ReportChatSheet } from "./ReportChatSheet.js";
import { ROUTES } from "../../routes.js";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

async function login(loginId = "TEST-S01", harness = createHarness()) {
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await waitFor(() => expect(screen.queryByLabelText("로그인 ID")).toBeNull());
  return harness;
}

const fab = () => screen.queryByRole("button", { name: "질문" });
const sheet = () => screen.queryByRole("dialog", { name: "보고서 질문" });

async function openSheet() {
  fireEvent.click(await screen.findByRole("button", { name: "질문" }));
  return screen.findByRole("dialog", { name: "보고서 질문" });
}

function ask(question = "어제 식사는 하셨나요?") {
  fireEvent.change(screen.getByRole("textbox", { name: "질문" }), { target: { value: question } });
  fireEvent.click(screen.getByRole("button", { name: "보내기" }));
}

const answer = (over: Partial<ChatAnswer>): ChatAnswer => ({ answerType: "ANSWERED", sentences: [], sources: [], statisticsLink: false, ...over });

describe("CM-070 공통 챗봇 시트", () => {
  it("떠 있는 버튼은 시트를 열고, 답과 출처가 보이며, 답을 기다리는 동안 보내기가 꺼진다", async () => {
    const harness = await login();
    const spy = vi.spyOn(harness.services.api, "askReport");
    const dialog = await openSheet();
    expect(within(dialog).getByText("AI 답은 틀릴 수 있어요")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "질문" }).getAttribute("maxlength")).toBe("500");

    ask();
    expect((screen.getByRole("button", { name: "보내기" }) as HTMLButtonElement).disabled).toBe(true);
    expect(await within(dialog).findByText("[1]")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: /12월 7일 일일 리포트 · 안부확인 기록/ })).toBeTruthy();
    // 홈에서는 범위가 없습니다.
    expect(spy).toHaveBeenCalledWith({ question: "어제 식사는 하셨나요?" });
  });

  it("홈에는 입력칸 없이 떠 있는 버튼으로 열고, 출처를 누르면 시트를 닫고 보고서 보기로 가며, 뒤로가기는 원래 화면으로 간다", async () => {
    await login();
    await openSheet();
    expect(screen.queryByRole("button", { name: "보고서에 질문" })).toBeNull();
    ask();
    fireEvent.click(await screen.findByRole("button", { name: /안부확인 기록/ }));
    expect(await screen.findByRole("heading", { name: "보고서 보기" })).toBeTruthy();
    expect(sheet()).toBeNull();
    await act(async () => void router.navigate!(-1));
    expect(await screen.findByRole("button", { name: "질문" })).toBeTruthy();
    expect(sheet()).toBeNull();
  });

  it.each(["닫기", "뒤로가기", "다른 화면"])("%s 해도 질문과 답이 남고 다시 열면 맨 아래로 간다", async (how) => {
    await login();
    await openSheet();
    ask();
    await screen.findByText("[1]");

    if (how === "닫기") fireEvent.click(screen.getByRole("button", { name: "닫기" }));
    else await act(async () => void (how === "뒤로가기" ? router.navigate!(-1) : router.navigate!(ROUTES.myInfo)));
    await waitFor(() => expect(sheet()).toBeNull());

    const again = await openSheet();
    expect(within(again).getByText("어제 식사는 하셨나요?")).toBeTruthy();
    expect(within(again).getByText("[1]")).toBeTruthy();
  });

  it("출처로 보고서에 갔다 와서 다시 열어도 앞의 질문과 답이 남아 있다", async () => {
    await login();
    // 홈 입력칸은 뺐습니다(12/21 사용자 결정, #1115). 떠 있는 버튼으로 엽니다.
    await openSheet();
    ask();
    fireEvent.click(await screen.findByRole("button", { name: /안부확인 기록/ }));
    expect(await screen.findByRole("heading", { name: "보고서 보기" })).toBeTruthy();
    await act(async () => void router.navigate!(-1));
    const again = await openSheet();
    expect(within(again).getByText("어제 식사는 하셨나요?")).toBeTruthy();
    expect(within(again).getByText("[1]")).toBeTruthy();
  });

  it("답을 기다리는 중에 시트를 닫았다 열어도 그 답이 목록에 들어온다", async () => {
    const harness = await login();
    let finish!: (value: ChatAnswer) => void;
    vi.spyOn(harness.services.api, "askReport").mockReturnValue(new Promise<ChatAnswer>((resolve) => (finish = resolve)));
    await openSheet();
    ask();
    fireEvent.click(screen.getByRole("button", { name: "닫기" }));
    await waitFor(() => expect(sheet()).toBeNull());
    const again = await openSheet();
    expect(within(again).getByText("답을 찾고 있습니다")).toBeTruthy();
    expect((screen.getByRole("button", { name: "보내기" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => finish(answer({ sentences: [{ text: "늦게 온 답", sourceNos: [] }] })));
    expect(await within(again).findByText("늦게 온 답")).toBeTruthy();
  });

  it("로그아웃한 뒤 다른 계정으로 로그인하면 앞 계정의 질문과 답이 없다", async () => {
    const harness = await login("TEST-S01");
    await openSheet();
    ask();
    await screen.findByText("[1]");
    fireEvent.click(screen.getByRole("button", { name: "닫기" }));
    await waitFor(() => expect(sheet()).toBeNull());

    await act(async () => void router.navigate!(ROUTES.myInfo));
    fireEvent.click(await screen.findByRole("button", { name: "로그아웃" }));
    const confirm = await screen.findByRole("dialog", { name: "로그아웃" });
    fireEvent.click(within(confirm).getByRole("button", { name: "로그아웃" }));
    fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-W01" } });
    fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "로그인" }));
    await waitFor(() => expect(screen.queryByLabelText("로그인 ID")).toBeNull());

    const again = await openSheet();
    expect(within(again).queryByText("어제 식사는 하셨나요?")).toBeNull();
    expect(within(again).queryByText("[1]")).toBeNull();
    expect(harness.services).toBeTruthy();
  });

  it("21번째 질문을 하면 가장 오래된 1턴이 빠지고, 대화 지우기를 누르면 목록이 빈다", async () => {
    const harness = await login();
    vi.spyOn(harness.services.api, "askReport").mockResolvedValue(answer({ sentences: [{ text: "답입니다", sourceNos: [] }] }));
    const dialog = await openSheet();
    for (let n = 1; n <= CHAT_HISTORY_MAX_TURNS + 1; n++) {
      ask(`질문 ${n}번`);
      await within(dialog).findByText(`질문 ${n}번`);
      await waitFor(() => expect((screen.getByRole("button", { name: "보내기" }) as HTMLButtonElement).disabled).toBe(true));
      await waitFor(() => expect(within(dialog).getAllByText("답입니다")).toHaveLength(Math.min(n, CHAT_HISTORY_MAX_TURNS)));
    }
    expect(within(dialog).queryByText("질문 1번")).toBeNull();
    expect(within(dialog).getByText("질문 2번")).toBeTruthy();
    expect(within(dialog).getByText("질문 21번")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "대화 지우기" }));
    expect(within(dialog).queryByText("질문 21번")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "대화 지우기" })).toBeNull();
  });

  it("질문마다 그때의 범위를 보여 주고, 기기 저장소에는 질문·답을 쓰지 않으며, 앞 질문을 서버에 보내지 않는다", async () => {
    const harness = await login();
    const spy = vi.spyOn(harness.services.api, "askReport");
    const dialog = await openSheet();
    ask("첫 질문");
    await within(dialog).findByText("[1]");
    await waitFor(() => expect((within(dialog).getByLabelText("질문") as HTMLInputElement).value).toBe(""));
    ask("둘째 질문");
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    expect(spy.mock.calls[1]![0]).toEqual({ question: "둘째 질문" });
    expect(within(dialog).getAllByText("범위: 전체").length).toBeGreaterThan(1);
    for (const store of [localStorage, sessionStorage]) {
      expect(JSON.stringify({ ...store })).not.toMatch(/첫 질문|둘째 질문|안부확인/);
    }
  });

  it("사건 대응 화면에는 버튼이 없다", async () => {
    const harness = await login();
    const incident = harness.server.incidents.create();
    await act(async () => void router.navigate!(ROUTES.incident(incident.id)));
    await screen.findByRole("group", { name: "조치" });
    expect(fab()).toBeNull();
  });

  it("승인 대기 화면(온보딩)에는 버튼이 없다", async () => {
    await login("TEST-P01");
    await screen.findByRole("heading", { name: /승인/ });
    expect(fab()).toBeNull();
  });

  it("한 대상자 화면에서는 recipientId를, 고른 범위가 전체면 아무것도 싣지 않는다", async () => {
    const harness = await login("TEST-W01");
    const spy = vi.spyOn(harness.services.api, "askReport");
    await act(async () => void router.navigate!("/sw/reports/60000000-0000-4000-8000-000000000001"));
    await screen.findByRole("heading", { name: "종합 상태" });
    const dialog = await openSheet();
    ask();
    await waitFor(() => expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ recipientId: "10000000-0000-4000-8000-000000000001" })));
    await screen.findByText("[1]");

    fireEvent.change(within(dialog).getByLabelText("범위"), { target: { value: "" } });
    ask("전체에서 찾아 주세요");
    await waitFor(() => expect(spy).toHaveBeenLastCalledWith({ question: "전체에서 찾아 주세요" }));
  });

  it("상세를 받기 전에 열어도 화면의 대상자가 범위가 된다(ST-050)", async () => {
    const harness = await login("TEST-S01");
    const spy = vi.spyOn(harness.services.api, "askReport");
    const original = harness.services.api.getVisitLog.bind(harness.services.api);
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(harness.services.api, "getVisitLog").mockImplementation(async (id: string) => {
      await gate;
      return original(id);
    });
    await act(() => router.navigate!(ROUTES.visitLog("40000000-0000-4000-8000-000000000001")));
    await openSheet();
    await act(async () => release());
    await screen.findByRole("heading", { name: "공통 항목" });
    ask();
    await waitFor(() => expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ recipientId: "10000000-0000-4000-8000-000000000001" })));
  });

  it("사건 기록(ST-031)에서는 그 대상자가 범위다", async () => {
    const harness = await login();
    const spy = vi.spyOn(harness.services.api, "askReport");
    const incident = harness.server.incidents.create({ ...INCIDENT_SCENARIOS.record, silent: true });
    await act(() => router.navigate!(ROUTES.incident(incident.id)));
    await openSheet();
    ask();
    await waitFor(() => expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ recipientId: expect.any(String) })));
  });

  it("보고서를 범위로 알린 화면에서는 reportId만 싣는다", async () => {
    function Host() {
      const history = useChatHistory("tester");
      return <ReportChatSheet role="SOCIAL_WORKER" scope={{ reportId, reportDate: "2026-12-07" }} history={history} onClose={() => {}} />;
    }
    const harness = createHarness();
    const spy = vi.spyOn(harness.services.api, "askReport").mockResolvedValue(answer({}));
    const reportId = "60000000-0000-4000-8000-000000000001";
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SessionProvider services={harness.services}>
          <MemoryRouter>
            <Host />
          </MemoryRouter>
        </SessionProvider>
      </QueryClientProvider>,
    );
    expect((screen.getByRole("combobox", { name: "범위" }) as HTMLSelectElement).selectedOptions[0]?.textContent).toBe("보고서 (12월 7일)");
    ask();
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ question: "어제 식사는 하셨나요?", reportId }));
  });

  it.each([
    ["CHAT_RATE_LIMITED", 429],
    ["CHAT_BUSY", 503],
  ])("%s 이면 잠시 뒤 다시 질문해 달라고 하고 보내기가 다시 켜진다", async (code, status) => {
    const harness = await login();
    vi.spyOn(harness.services.api, "askReport").mockRejectedValue(new ApiError(code, "서버 문구", status, null, null));
    await openSheet();
    ask();
    expect(await screen.findByText("잠시 뒤 다시 질문해 주세요")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "질문" }), { target: { value: "다시" } });
    expect((screen.getByRole("button", { name: "보내기" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    ["사회복지사이고 statisticsLink가 true", "TEST-W01", true, true],
    ["statisticsLink가 false", "TEST-W01", false, false],
    ["생활지원사", "TEST-S01", true, false],
  ])("집계 안내: %s", async (_, loginId, statisticsLink, hasLink) => {
    const harness = await login(loginId);
    vi.spyOn(harness.services.api, "askReport").mockResolvedValue(
      answer({ answerType: "AGGREGATE_REDIRECT", sentences: [{ text: "통계 화면에서 확인해 주세요", sourceNos: [] }], statisticsLink }),
    );
    await openSheet();
    ask();
    await screen.findByText("통계 화면에서 확인해 주세요");
    expect(screen.queryByRole("link", { name: "통계 화면 열기" }) !== null).toBe(hasLink);
  });

  it("긴급 창이 뜨면 시트는 닫히고 창이 보인다", async () => {
    const harness = await login();
    await openSheet();
    act(() => void harness.server.incidents.create());
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
    await waitFor(() => expect(sheet()).toBeNull());
  });

  it("/chat 경로는 없다", () => {
    expect(Object.values(ROUTES)).not.toContain("/chat");
  });
});
