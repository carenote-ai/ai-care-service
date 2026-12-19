// 이슈 #146 중간발표 범위: 보호자 홈(GD-010)을 mock 서버와 연결해 확인합니다.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { mockGuardianRecipients } from "../../mocks/fixtures.js";
import { createHarness, renderApp } from "../../testing/renderApp.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

async function openHome(harness = createHarness()) {
  const view = renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-G01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "보호자 홈" });
  return { ...view, harness };
}

/** 보호자 화면이 받는 전달본 목록 항목 */
function reportItem(n: number) {
  return {
    id: `20000000-0000-4000-8000-00000000000${n}`,
    type: "DAILY",
    date: `2026-12-0${n}`,
    summaryLine: `${n}일 요약`,
    recipient: { id: "10000000-0000-4000-8000-000000000001", name: "홍○○" },
    isTest: false,
    isNew: n === 4,
  };
}

/** 보호자 목록 응답만 바꿔 끼우는 harness (나머지 요청은 mock 서버가 처리) */
function harnessWithList(data: unknown, path = "/recipients") {
  const base = createHarness();
  const fetchImpl: typeof fetch = async (input, init) => {
    const req = new Request(input instanceof Request ? input : new URL(String(input), "http://mock.local"), init);
    if (req.method === "GET" && new URL(req.url).pathname.endsWith(path)) {
      return new Response(JSON.stringify({ data, meta: { nextCursor: null, traceId: "t" } }), { status: 200 });
    }
    return base.server.fetch(input, init);
  };
  return createHarness({ server: base.server, cookieJar: base.cookieJar, fetch: fetchImpl });
}

describe("GD-010 보호자 홈", () => {
  it("연결된 어르신 카드(정상), 기관명·기관 대표 전화, 최근 보고서가 보인다", async () => {
    await openHome();
    const card = (await screen.findByRole("heading", { name: "홍○○" })).closest("section")!;
    expect(within(card).getByText("정상")).toBeTruthy();
    expect(within(card).getByText("아직 받은 보고서가 없습니다")).toBeTruthy();
    expect(within(card).getByRole("link", { name: "홍○○ 님께 전화 걸기" }).getAttribute("href")).toBe("tel:010-0000-0000");
    expect((await screen.findByRole("link", { name: /일일 리포트/ })).getAttribute("href")).toBe(
      "/gd/reports/00000000-0000-4000-8000-0000000009a1",
    );
    expect(screen.getByText("시범 기관")).toBeTruthy();
    expect(screen.getByRole("link", { name: "시범 기관 02-000-0000 전화 걸기" }).getAttribute("href")).toBe("tel:02-000-0000");
    expect(screen.queryByText("응급 시 직접 119에 신고하세요")).toBeNull();
    expect(screen.queryByText("확인이 필요합니다")).toBeNull();
  });

  it("진행 중 사건이 있는 어르신이 있으면 빨간 카드와 119 안내가 보이고, 상황 보기로 GD-020에 간다", async () => {
    const harness = createHarness();
    harness.server.incidents.create({ recipientName: "홍○○", camera: "거실", dueInSec: 30, guardian: { isAlertEnabled: true } });
    await openHome(harness);
    const card = (await screen.findByRole("heading", { name: "홍○○" })).closest("section")!;
    await waitFor(() => expect(within(card).getByText("확인 필요")).toBeTruthy());
    const alert = screen.getAllByRole("alert").find((el) => el.textContent?.includes("응급 시 직접 119에 신고하세요"))!;
    expect(within(alert).getByText("확인이 필요합니다")).toBeTruthy();
    expect(alert.querySelector('a[href^="tel:"]')).toBeNull();
    fireEvent.click(within(alert).getByRole("button", { name: "상황 보기" }));
    expect(await screen.findByRole("heading", { name: "담당자 대응 현황" })).toBeTruthy();
  });

  it("공유 알림이 꺼진 어르신의 사건은 홈 상태를 바꾸지 않는다", async () => {
    const harness = createHarness();
    harness.server.incidents.create({ recipientName: "홍○○", camera: "거실", dueInSec: 30, guardian: { isAlertEnabled: false } });
    await openHome(harness);
    const card = (await screen.findByRole("heading", { name: "홍○○" })).closest("section")!;
    expect(within(card).getByText("정상")).toBeTruthy();
    expect(screen.queryByText("응급 시 직접 119에 신고하세요")).toBeNull();
  });

  it("마지막 보고서 전달 날짜를 보이고, 전화번호가 없으면 전화 걸기를 숨긴다", async () => {
    const [item] = mockGuardianRecipients();
    await openHome(harnessWithList([{ ...item, phone: null, lastReportDeliveredAt: "2026-12-05T01:00:00Z" }]));
    expect(await screen.findByText("최근 보고서 2026년 12월 5일")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /님께 전화 걸기/ })).toBeNull();
  });

  it("어르신마다 기관이 같으면 기관 연락처는 한 번만 보인다", async () => {
    const [item] = mockGuardianRecipients();
    await openHome(
      harnessWithList([item, { ...item, id: "10000000-0000-4000-8000-000000000002", name: "김○○" }]),
    );
    await screen.findByRole("heading", { name: "김○○" });
    expect(screen.getAllByText("시범 기관")).toHaveLength(1);
  });

  it("최근 보고서는 받은 순서의 앞 3건만 보이고 새 글을 표시한다", async () => {
    await openHome(harnessWithList([4, 3, 2, 1].map(reportItem), "/reports"));
    const card = (await screen.findByRole("heading", { name: "최근 보고서" })).closest("section")!;
    await within(card).findByText(/12월 4일/);
    expect(within(card).getAllByRole("link")).toHaveLength(3);
    expect(within(card).queryByText(/12월 1일/)).toBeNull();
    expect(within(card).getAllByText("새 글")).toHaveLength(1);
  });

  it("받은 보고서가 없으면 빈 상태 문구를 보인다", async () => {
    await openHome(harnessWithList([], "/reports"));
    expect(await screen.findByText("아직 전달받은 보고서가 없습니다.")).toBeTruthy();
  });

  it("보고서 목록을 못 받으면 어르신 카드는 두고 최근 보고서 칸만 다시 시도를 보인다", async () => {
    await openHome(harnessWithList({ broken: true }, "/reports"));
    const card = (await screen.findByRole("heading", { name: "최근 보고서" })).closest("section")!;
    expect(await within(card).findByRole("button", { name: "다시 시도" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "홍○○" })).toBeTruthy();
  });

  it("연결된 어르신이 없으면 빈 상태에 어르신 추가 버튼이 있고, 누르면 GD-040으로 간다(이슈 1002)", async () => {
    await openHome(harnessWithList([]));
    expect(await screen.findByText("연결된 어르신이 없습니다.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "어르신 추가" }));
    expect(await screen.findByRole("heading", { name: "어르신 추가" })).toBeTruthy();
    expect(screen.getByLabelText("초대 코드")).toBeTruthy();
  });

  it("연결된 어르신이 있으면 홈에 어르신 추가 버튼을 두지 않는다(들어오는 곳은 빈 상태와 CM-060)", async () => {
    await openHome();
    await screen.findByRole("heading", { name: "홍○○" });
    expect(screen.queryByRole("button", { name: "어르신 추가" })).toBeNull();
  });

  it("허용 목록 밖 필드가 섞인 응답은 화면에 쓰지 않고 오류 상태(다시 시도)를 보인다", async () => {
    const [item] = mockGuardianRecipients();
    await openHome(harnessWithList([{ ...item, suspicionScore: 0.9 }]));
    expect(await screen.findByRole("button", { name: "다시 시도" })).toBeTruthy();
    expect(screen.queryByText("홍○○")).toBeNull();
  });

  it("목록을 주기적으로 다시 받지 않는다(진입 때 한 번)", async () => {
    const { harness } = await openHome();
    await screen.findByRole("heading", { name: "홍○○" });
    const count = () => harness.server.requests.filter((r) => r.path === "/recipients").length;
    expect(count()).toBe(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(count()).toBe(1);
  });
});
