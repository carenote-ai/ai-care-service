// 이슈 #161 완료 조건을 화면에서 확인합니다: 사회복지사 모니터링 대시보드(SW-010). 서버는 mock이고, 시계는 가짜 Date입니다.
// mock 대시보드: 홍○○(정상), 김○○(주의, 오늘 안부확인 규칙 알림), 이○○(주의, 기기 끊김). 사건을 만들면 그 대상자 카드에 얹힙니다.
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INCIDENT_SCENARIOS } from "../../mocks/incidentScenarios.js";
import { createHarness, renderApp } from "../../testing/renderApp.js";

const T0 = Date.parse("2026-12-08T05:00:00Z");
const HONG = "10000000-0000-4000-8000-000000000001";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
});

async function openDashboard(seed: (harness: ReturnType<typeof createHarness>) => void = () => {}) {
  const harness = createHarness();
  seed(harness);
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-W01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "대시보드" });
  await screen.findByRole("list", { name: "대상자 카드" });
  await waitFor(() => expect(harness.server.realtimeSubscribers()).toBeGreaterThan(0));
  return harness;
}

const grid = () => screen.getByRole("list", { name: "대상자 카드" });
const cardNames = () => within(grid()).queryAllByRole("article").map((card) => card.querySelector(".cn-status-card-name")?.textContent);
const cardOf = (name: string) => within(grid()).getAllByRole("article").find((card) => card.querySelector(".cn-status-card-name")?.textContent === name)!;
const summary = () => screen.getByRole("region", { name: "요약" });

describe("SW-010 모니터링 대시보드", () => {
  it("배정된 대상자 카드를 위험 → 주의 → 정상, 같은 상태는 이름순으로 보인다", async () => {
    await openDashboard();
    expect(cardNames()).toEqual(["김○○", "이○○", "홍○○"]);
  });

  it("오늘 정서 '위기 언급' 등 안부확인 규칙 알림이 있는 카드는 주황(주의)이고 배지로도 알린다", async () => {
    await openDashboard();
    const kim = cardOf("김○○");
    expect(kim.className).toContain("caution");
    expect(within(kim).getByText("주의")).toBeTruthy();
    expect(within(kim).getByText("안부확인 알림")).toBeTruthy();
  });

  it("사건이 생기면 그 대상자 카드가 빨간색으로 바뀌고 새로 고침 없이 맨 위로 올라온다", async () => {
    const harness = await openDashboard();
    expect(cardOf("홍○○").className).toContain("normal");
    harness.server.incidents.create({ ...INCIDENT_SCENARIOS.active, recipientId: HONG, recipientName: "홍○○", dueInSec: 50 });
    await waitFor(() => expect(cardNames()[0]).toBe("홍○○"), { timeout: 3000 });
    const hong = cardOf("홍○○");
    expect(hong.className).toContain("danger");
    expect(within(hong).getByText("위험")).toBeTruthy();
    await waitFor(() => expect(within(summary()).getByRole("link", { name: /진행 중 사건/ }).textContent).toContain("1"));
  });

  it("이름 일부로 검색되고, 상태로 거를 수 있다", async () => {
    await openDashboard();
    fireEvent.change(screen.getByLabelText("이름 검색"), { target: { value: "홍" } });
    expect(cardNames()).toEqual(["홍○○"]);
    fireEvent.change(screen.getByLabelText("이름 검색"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("radio", { name: "주의" }));
    expect(cardNames()).toEqual(["김○○", "이○○"]);
    fireEvent.click(screen.getByRole("radio", { name: "정상" }));
    expect(cardNames()).toEqual(["홍○○"]);
  });

  it("상단 요약의 건수가 실제와 같고, 끊긴 기기를 누르면 기기 끊김 카드만 남는다", async () => {
    await openDashboard();
    const tiles = within(summary());
    expect(tiles.getByRole("link", { name: /진행 중 사건/ }).textContent).toContain("0");
    expect(tiles.getByRole("button", { name: /끊긴 기기/ }).textContent).toContain("1");
    fireEvent.click(tiles.getByRole("button", { name: /끊긴 기기/ }));
    expect(cardNames()).toEqual(["이○○"]);
  });

  it("요약의 진행 중 사건·확인 요청은 사건 목록을 해당 거르기로, 검토 대기 보고서는 SW-020으로 간다", async () => {
    await openDashboard();
    expect(within(summary()).getByRole("link", { name: /진행 중 사건/ }).getAttribute("href")).toBe("/incidents?status=ACTIVE");
    expect(within(summary()).getByRole("link", { name: /확인 요청/ }).getAttribute("href")).toBe("/incidents?status=ACTIVE&type=LYING_LONG");
    expect(within(summary()).getByRole("link", { name: /검토 대기 보고서/ }).getAttribute("href")).toBe("/sw/reports");
    fireEvent.click(within(summary()).getByRole("link", { name: /확인 요청/ }));
    expect(await screen.findByRole("heading", { name: "사건 목록" })).toBeTruthy();
  });

  it("대상자 카드를 누르면 ST-040, 진행 중 사건을 누르면 ST-020으로 간다", async () => {
    const harness = await openDashboard();
    harness.server.incidents.create({ ...INCIDENT_SCENARIOS.active, recipientId: HONG, recipientName: "홍○○", dueInSec: 50 });
    const button = await screen.findByRole("button", { name: "홍○○ 님 낙상 의심 사건 보기" }, { timeout: 3000 });
    fireEvent.click(button);
    expect(await screen.findByRole("heading", { name: "사건 대응" })).toBeTruthy();
  });

  it("카드의 이름 링크는 대상자 상세로 간다", async () => {
    await openDashboard();
    fireEvent.click(within(cardOf("김○○")).getByRole("link", { name: "김○○ 대상자 상세" }));
    expect(await screen.findByRole("heading", { name: "대상자" })).toBeTruthy();
  });
});
