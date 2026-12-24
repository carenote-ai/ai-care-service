// 이슈 #158 완료 조건을 화면에서 확인합니다: 생활지원사 홈(CW-010)의 사건 카드. 서버는 mock이고, 시계는 가짜 Date입니다.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INCIDENT_SCENARIOS } from "../../mocks/incidentScenarios.js";
import type { MockIncidentInit } from "../../mocks/mockServer.js";
import { createHarness, renderApp } from "../../testing/renderApp.js";

const T0 = Date.parse("2026-12-08T05:00:00Z");
const MIN = 60;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
});

const make = (init: MockIncidentInit) => ({ silent: true, ...init });

async function openHome(seed: (harness: ReturnType<typeof createHarness>) => void = () => {}) {
  const harness = createHarness();
  seed(harness);
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-S01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "홈" });
  await waitFor(() => expect(harness.server.realtimeSubscribers()).toBeGreaterThan(0));
  return harness;
}

/** 홈의 사건 카드(`aria-label="사건"` 묶음 안의 article) */
const cards = () => screen.queryAllByRole("article");
const cardNames = () => cards().map((card) => card.getAttribute("aria-label"));

describe("CW-010 사건 카드", () => {
  it("사건이 없으면 카드 묶음이 없다", async () => {
    await openHome();
    await screen.findByText("홍○○");
    expect(screen.queryByRole("region", { name: "사건" })).toBeNull();
  });

  it("진행 중 사건은 빨간 카드로 남은 시간이 짧은 순이고, 누르면 ST-020으로 간다", async () => {
    await openHome(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.active, recipientName: "늦○○", dueInSec: 50, detectedAgoSec: 5 * MIN }));
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.active, recipientName: "급○○", dueInSec: 20, detectedAgoSec: 6 * MIN }));
    });
    await waitFor(() => expect(cards().length).toBe(2), { timeout: 3000 });
    expect(cardNames()).toEqual(["낙상 의심 급○○", "낙상 의심 늦○○"]);
    expect(cards()[0]!.className).toContain("cn-tone-danger");
    fireEvent.click(screen.getByRole("button", { name: "급○○ 님 낙상 의심 확인하기" }));
    expect(await screen.findByRole("heading", { name: "사건 대응" })).toBeTruthy();
    expect(screen.getAllByText("급○○").length).toBeGreaterThan(0);
  });

  it("재확인 중인 사건 카드는 남은 시간 대신 재확인 문구를 보인다", async () => {
    await openHome(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.active, status: "NOTIFYING_2ND", timer: "RECHECK", dueInSec: 10 }));
    });
    await waitFor(() => expect(cards().length).toBe(1), { timeout: 3000 });
    expect(cards()[0]!.textContent).toContain("상태를 다시 확인하고 있습니다.");
    expect(within(cards()[0]!).queryByRole("timer")).toBeNull();
    expect(cards()[0]!.textContent).not.toContain("조치까지");
  });

  it("누움 확인 요청은 주황, 회복 확인 대기는 초록 '확인 필요'이고 둘 다 ST-010과 같은 순서로 아래에 놓인다", async () => {
    await openHome(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.recovery, recipientName: "회○○", detectedAgoSec: 20 * MIN }));
      server.incidents.create(make({ type: "LYING_LONG", recipientName: "눕○○", dueInSec: 30, detectedAgoSec: 10 * MIN }));
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.active, recipientName: "위○○", dueInSec: 40, detectedAgoSec: 3 * MIN }));
    });
    await waitFor(() => expect(cards().length).toBe(3), { timeout: 3000 });
    expect(cardNames()).toEqual(["낙상 의심 위○○", "누움 확인 요청 눕○○", "낙상 의심 회○○"]);
    expect(cards()[1]!.className).toContain("cn-tone-warning");
    expect(cards()[2]!.className).toContain("cn-tone-success");
    expect(cards()[2]!.textContent).toContain("확인 필요");
  });

  it("현장 대응으로 끝난 사건은 회색 '대응 중' 카드로 남고, 60분이 지나면 사라진다", async () => {
    await openHome(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.acting, recipientName: "대○○", detectedAgoSec: 30 * MIN }));
    });
    await waitFor(() => expect(cards().length).toBe(1), { timeout: 3000 });
    expect(cards()[0]!.className).toContain("cn-tone-info");
    expect(cards()[0]!.textContent).toContain("대응 중");
    // 시나리오의 주소 보기 시간(42분)이 지나면 서버가 준 contactViewUntil이 지나 카드가 사라진다
    act(() => vi.setSystemTime(T0 + 43 * 60 * 1000));
    await waitFor(() => expect(cards().length).toBe(0), { timeout: 3000 });
  });
});
