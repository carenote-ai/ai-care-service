// 이슈 #183 완료 조건을 화면에서 확인합니다: 담당자 `ST-020`의 남은 열람 시간·"10분 연장", 보호자 `GD-020`의 남은 열람 시간, `LIVE_CLOSED` 문구.
// 서버는 mock(열람 10분·연장 3번은 mock 값)이고, 시계는 가짜 Date입니다.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockIncidentInit } from "../../mocks/mockServer.js";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";

const T0 = Date.parse("2026-12-08T05:00:00Z");
const TICK = { timeout: 2500 };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
});

async function logIn(loginId: string) {
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
}

async function openStaff(init: MockIncidentInit) {
  const harness = createHarness();
  renderApp("/", harness);
  await logIn("TEST-S01");
  await screen.findByRole("heading", { name: "홈" });
  await waitFor(() => expect(harness.server.realtimeSubscribers()).toBeGreaterThan(0));
  const incident = harness.server.incidents.create({ silent: true, ...init });
  act(() => void router.navigate!(`/incidents/${incident.id}`));
  await screen.findByRole("heading", { name: "사건 대응" });
  return { server: harness.server, incident };
}

async function openGuardian(init: MockIncidentInit) {
  const harness = createHarness();
  const incident = harness.server.incidents.create({ recipientName: "홍○○", guardian: { isAlertEnabled: true }, silent: true, ...init });
  renderApp("/", harness);
  await logIn("TEST-G01");
  const dialog = await screen.findByRole("alertdialog").catch(() => null);
  if (dialog) fireEvent.click(screen.getByRole("button", { name: "확인하기" }));
  else fireEvent.click(await screen.findByRole("button", { name: "상황 보기" }));
  await screen.findByRole("heading", { name: "담당자 대응 현황" });
  return { server: harness.server, incident };
}

const liveCard = (name: string) => screen.getByRole("heading", { name }).closest("section") as HTMLElement;
const remainingText = (name: string) => within(liveCard(name)).queryByText(/^\d+:\d\d$/)?.textContent ?? null;
const extendButton = () => within(liveCard("실시간")).getByRole("button", { name: "10분 연장" }) as HTMLButtonElement;

describe("ST-020 담당자: 남은 열람 시간과 10분 연장", () => {
  it("열람 중이면 남은 시간이 보이고, 연장하면 누른 때부터 10분으로 다시 잡힌다", async () => {
    const { server, incident } = await openStaff({ liveInSec: 4 * 60 });
    await screen.findByRole("heading", { name: "실시간" });
    expect(remainingText("실시간")).toBe("4:00");
    act(() => vi.setSystemTime(T0 + 60_000));
    await waitFor(() => expect(remainingText("실시간")).toBe("3:00"), TICK);

    fireEvent.click(extendButton());
    await waitFor(() => expect(remainingText("실시간")).toBe("10:00"), TICK);
    expect(server.incidents.get(incident.id)!.liveExtendCount).toBe(1);
  });

  it("3번 연장하면 서버의 canExtendLive가 거짓이 되어 연장 버튼이 막힌다", async () => {
    const { server, incident } = await openStaff({ liveInSec: 5 * 60 });
    await screen.findByRole("heading", { name: "실시간" });
    for (let i = 1; i <= 3; i++) {
      await waitFor(() => expect(extendButton().disabled).toBe(false));
      fireEvent.click(extendButton());
      await waitFor(() => expect(server.incidents.get(incident.id)!.liveExtendCount).toBe(i));
    }
    await waitFor(() => expect(extendButton().disabled).toBe(true));
    expect(remainingText("실시간")).toBe("10:00");
  });

  it("서버가 연장을 거절하면(409) 안내를 보이고 남은 시간은 그대로다", async () => {
    const { server, incident } = await openStaff({ liveInSec: 5 * 60 });
    await screen.findByRole("heading", { name: "실시간" });
    act(() => server.incidents.update(incident.id, { liveExtendCount: 3 }, { silent: true }));
    fireEvent.click(extendButton());
    await within(liveCard("실시간")).findByRole("alert");
    expect(within(liveCard("실시간")).getByRole("alert").textContent).toBe("더 연장할 수 없습니다.");
    await waitFor(() => expect(extendButton().disabled).toBe(true));
    expect(remainingText("실시간")).toBe("5:00");
  });

  it("LIVE_CLOSED를 받으면 reason에 따라 이유 문구를 보이고 연장 버튼이 없다", async () => {
    const { server, incident } = await openStaff({ liveInSec: 5 * 60 });
    await screen.findByRole("heading", { name: "실시간" });
    act(() => server.emitLiveClosed(incident.id, "TIME_OVER"));
    await within(liveCard("실시간")).findByText("열람 시간이 끝났습니다");
    expect(within(liveCard("실시간")).queryByRole("button", { name: "10분 연장" })).toBeNull();
  });

  it("다른 사건의 LIVE_CLOSED는 무시하고, 사건 종료 LIVE_CLOSED는 '사건이 종료되었습니다'이다", async () => {
    const { server, incident } = await openStaff({ liveInSec: 5 * 60 });
    await screen.findByRole("heading", { name: "실시간" });
    act(() => server.emitLiveClosed("20000000-0000-4000-8000-0000000000ff", "TIME_OVER"));
    expect(remainingText("실시간")).toBe("5:00");
    act(() => server.emitLiveClosed(incident.id, "INCIDENT_CLOSED"));
    await within(liveCard("실시간")).findByText("사건이 종료되었습니다");
  });

  it("남은 시간이 0이 되면 서버에 다시 묻고, 서버가 닫았으면 '열람 시간이 끝났습니다'이다", async () => {
    const { server, incident } = await openStaff({ liveInSec: 30 });
    await screen.findByRole("heading", { name: "실시간" });
    const detailCalls = () => server.requests.filter((r) => r.method === "GET" && r.path === `/incidents/${incident.id}`).length;
    const before = detailCalls();
    act(() => vi.setSystemTime(T0 + 31_000));
    await within(liveCard("실시간")).findByText("열람 시간이 끝났습니다", undefined, TICK);
    expect(detailCalls()).toBeGreaterThan(before);
  });

  it("보던 중 사건이 끝나면(상세의 live가 사라짐) '사건이 종료되었습니다'이다", async () => {
    const { server, incident } = await openStaff({ liveInSec: 5 * 60 });
    await screen.findByRole("heading", { name: "실시간" });
    act(() => server.incidents.update(incident.id, { status: "RESOLVED", timer: null, dueAt: null, action: { actionType: "ON_SITE", by: "SELF", actedAt: new Date(T0).toISOString() }, contactViewUntilMs: T0 + 3_600_000, contactViewBaseUntilMs: T0 + 3_600_000 }));
    await within(liveCard("실시간")).findByText("사건이 종료되었습니다");
  });

  it("열람 시간이 없는 사건과 1·2차가 아닌 담당자(조회만)에게는 실시간 영역이 없다", async () => {
    await openStaff({ liveInSec: null });
    expect(screen.queryByRole("heading", { name: "실시간" })).toBeNull();
    cleanup();
    localStorage.clear();
    await openStaff({ liveInSec: 5 * 60, canAct: false });
    expect(screen.queryByRole("heading", { name: "실시간" })).toBeNull();
  });
});

describe("GD-020 보호자: 남은 열람 시간(연장 버튼 없음)", () => {
  it("'실시간 보기'를 누르면 남은 열람 시간이 보이고 연장 버튼은 없다", async () => {
    const { server, incident } = await openGuardian({ liveInSec: 6 * 60 });
    expect(remainingText("실시간 보기")).toBeNull();
    fireEvent.click(within(liveCard("실시간 보기")).getByRole("button", { name: "실시간 보기" }));
    await waitFor(() => expect(remainingText("실시간 보기")).toBe("6:00"));
    expect(screen.queryByRole("button", { name: /연장/ })).toBeNull();
    expect(server.requests.filter((r) => r.path === `/incidents/${incident.id}/live-tokens`)).toHaveLength(1);
    act(() => vi.setSystemTime(T0 + 90_000));
    await waitFor(() => expect(remainingText("실시간 보기")).toBe("4:30"), TICK);
  });

  it("담당자가 연장하면 0이 되었을 때 서버에 다시 물어 새 시간으로 이어 간다", async () => {
    const { server, incident } = await openGuardian({ liveInSec: 20 });
    fireEvent.click(within(liveCard("실시간 보기")).getByRole("button", { name: "실시간 보기" }));
    await waitFor(() => expect(remainingText("실시간 보기")).toBe("0:20"));
    act(() => server.incidents.update(incident.id, { liveExpiresAtMs: T0 + 10 * 60_000 }, { silent: true }));
    act(() => vi.setSystemTime(T0 + 21_000));
    await waitFor(() => expect(remainingText("실시간 보기")).toBe("9:39"), TICK);
    expect(server.requests.filter((r) => r.path === `/incidents/${incident.id}/live-tokens`)).toHaveLength(2);
  });

  it("0이 되었을 때 서버가 끝났다고 하면(403) '열람 시간이 끝났습니다'이다", async () => {
    await openGuardian({ liveInSec: 10 });
    fireEvent.click(within(liveCard("실시간 보기")).getByRole("button", { name: "실시간 보기" }));
    await waitFor(() => expect(remainingText("실시간 보기")).toBe("0:10"));
    act(() => vi.setSystemTime(T0 + 11_000));
    await within(liveCard("실시간 보기")).findByText("열람 시간이 끝났습니다", undefined, TICK);
  });

  it("열람 시간이 지난 뒤 누르면 '열람 시간이 끝났습니다'이다", async () => {
    await openGuardian({ liveInSec: null });
    fireEvent.click(within(liveCard("실시간 보기")).getByRole("button", { name: "실시간 보기" }));
    await within(liveCard("실시간 보기")).findByText("열람 시간이 끝났습니다");
    expect(within(liveCard("실시간 보기")).queryByRole("button", { name: "실시간 보기" })).toBeNull();
  });

  it("LIVE_CLOSED를 받으면 이유 문구를 보인다", async () => {
    const { server, incident } = await openGuardian({ liveInSec: 5 * 60 });
    fireEvent.click(within(liveCard("실시간 보기")).getByRole("button", { name: "실시간 보기" }));
    await waitFor(() => expect(remainingText("실시간 보기")).toBe("5:00"));
    act(() => server.emitLiveClosed(incident.id, "INCIDENT_CLOSED"));
    await within(liveCard("실시간 보기")).findByText("사건이 종료되었습니다");
  });

  it("보던 중 사건이 끝나면 '사건이 종료되었습니다'를 보인다", async () => {
    const { server, incident } = await openGuardian({ liveInSec: 5 * 60 });
    fireEvent.click(within(liveCard("실시간 보기")).getByRole("button", { name: "실시간 보기" }));
    await waitFor(() => expect(remainingText("실시간 보기")).toBe("5:00"));
    act(() => server.incidents.close(incident.id, "RESOLVED"));
    await within(liveCard("실시간 보기")).findByText("사건이 종료되었습니다");
  });
});
