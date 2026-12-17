// 이슈 #184 완료 조건을 화면에서 확인합니다: 담당자 `ST-020`의 "실시간"과 보호자 `GD-020`의 "실시간 보기"가 사건 채널을 구독해 좌표를 스켈레톤으로 그리고,
// 연결이 끊겼다 돌아오면 새 티켓으로 다시 구독하며, 영상이 5초 이상 끊기면 안내 문구와 함께 스켈레톤으로 바뀝니다.
// 서버는 mock이고(좌표는 `emitFrame`), API 서버 2대 사이 전달(Redis pub/sub)은 서버 시험(`live-subscription.test.ts`)에서 봅니다.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveFrame } from "../../realtime/index.js";
import { SessionProvider } from "../../session/SessionProvider.js";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";
import type { MockIncidentInit } from "../../mocks/mockServer.js";
import { LiveSkeletonView } from "./LiveSkeletonView.js";

const T0 = Date.parse("2026-12-08T05:00:00Z");
const CAMERA_1 = "40000000-0000-4000-8000-000000000001";
const CAMERA_2 = "40000000-0000-4000-8000-000000000002";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
});

const joints = (x: number): LiveFrame["lm"] => Array.from({ length: 33 }, (_, i) => [x, i / 33, 0.9] as [number, number, number]);
const frameOf = (incidentId: string, deviceId: string, extra: Partial<LiveFrame> = {}): LiveFrame => ({
  incidentId,
  deviceId,
  posture: "LYING",
  lm: joints(0.5),
  recheckRequestId: null,
  seq: 1,
  ...extra,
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

describe("ST-020 담당자: 실시간 스켈레톤", () => {
  it("'실시간'을 누르기 전에는 구독하지 않고, 누르면 사건 채널을 구독해 들어오는 좌표를 그린다", async () => {
    const { server, incident } = await openStaff({ liveInSec: 5 * 60, cameras: [{ label: "거실" }, { label: "침실" }] });
    await screen.findByRole("heading", { name: "실시간" });
    expect(server.liveSubscriptions().size).toBe(0);
    expect(within(liveCard("실시간")).queryByLabelText("실시간 스켈레톤")).toBeNull();

    fireEvent.click(within(liveCard("실시간")).getByRole("button", { name: "실시간" }));
    await within(liveCard("실시간")).findByText("좌표를 기다리는 중입니다");
    await waitFor(() => expect(server.liveSubscriptions().get(incident.id)).toMatch(/^mock-ticket-/));

    act(() => server.emitFrame(frameOf(incident.id, CAMERA_1)));
    const view = await within(liveCard("실시간")).findByLabelText("실시간 스켈레톤");
    expect(within(view).getByText("마지막 수신 0초 전")).toBeTruthy();
    expect(within(view).getByRole("img", { name: "거실 관절 움직임" })).toBeTruthy();
  });

  it("카메라가 여러 대면 탭으로 바꾸고 카메라마다 마지막 수신 시각을 보인다", async () => {
    const { server, incident } = await openStaff({ liveInSec: 5 * 60, cameras: [{ label: "거실" }, { label: "침실" }] });
    fireEvent.click(await within(liveCard("실시간")).findByRole("button", { name: "실시간" }));
    await waitFor(() => expect(server.liveSubscriptions().size).toBe(1));
    act(() => server.emitFrame(frameOf(incident.id, CAMERA_1)));
    act(() => vi.setSystemTime(T0 + 4_000));
    act(() => server.emitFrame(frameOf(incident.id, CAMERA_2)));
    act(() => vi.setSystemTime(T0 + 7_000));

    const view = await within(liveCard("실시간")).findByLabelText("실시간 스켈레톤");
    const tabs = within(view).getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["거실", "침실"]);
    await waitFor(() => expect(within(view).getByText("마지막 수신 7초 전")).toBeTruthy(), { timeout: 2500 });
    fireEvent.click(tabs[1]!);
    await waitFor(() => expect(within(view).getByText("마지막 수신 3초 전")).toBeTruthy(), { timeout: 2500 });
  });

  it("다른 사건의 좌표는 그리지 않는다", async () => {
    const { server, incident } = await openStaff({ liveInSec: 5 * 60 });
    fireEvent.click(await within(liveCard("실시간")).findByRole("button", { name: "실시간" }));
    await waitFor(() => expect(server.liveSubscriptions().size).toBe(1));
    act(() => server.emitFrame(frameOf("20000000-0000-4000-8000-0000000000ff", CAMERA_1)));
    expect(within(liveCard("실시간")).getByText("좌표를 기다리는 중입니다")).toBeTruthy();
    expect(incident.id).not.toBe("20000000-0000-4000-8000-0000000000ff");
  });

  it("연결이 끊겼다 돌아오면 새 열람 토큰을 받아 다시 구독하고 스켈레톤이 이어진다", async () => {
    const { server, incident } = await openStaff({ liveInSec: 5 * 60 });
    fireEvent.click(await within(liveCard("실시간")).findByRole("button", { name: "실시간" }));
    await waitFor(() => expect(server.liveSubscriptions().size).toBe(1));
    const issued = () => server.requests.filter((r) => r.path === `/incidents/${incident.id}/live-tokens`).length;
    expect(issued()).toBe(1);
    const firstTicket = server.liveSubscriptions().get(incident.id);

    act(() => server.dropRealtime());
    expect(server.liveSubscriptions().size).toBe(0);
    act(() => server.restoreRealtime());
    await waitFor(() => expect(issued()).toBe(2));
    await waitFor(() => expect(server.liveSubscriptions().size).toBe(1));
    expect(server.liveSubscriptions().get(incident.id)).not.toBe(firstTicket); // 1회용이라 새 티켓
    act(() => server.emitFrame(frameOf(incident.id, CAMERA_1)));
    expect(await within(liveCard("실시간")).findByLabelText("실시간 스켈레톤")).toBeTruthy();
  });

  it("열람이 닫히면(LIVE_CLOSED) 닫힌 문구를 보이고 스켈레톤을 더 그리지 않는다", async () => {
    const { server, incident } = await openStaff({ liveInSec: 5 * 60 });
    fireEvent.click(await within(liveCard("실시간")).findByRole("button", { name: "실시간" }));
    await waitFor(() => expect(server.liveSubscriptions().size).toBe(1));
    act(() => server.emitFrame(frameOf(incident.id, CAMERA_1)));
    act(() => server.emitLiveClosed(incident.id, "TIME_OVER"));
    await within(liveCard("실시간")).findByText("열람 시간이 끝났습니다");
    expect(within(liveCard("실시간")).queryByLabelText("실시간 스켈레톤")).toBeNull();
    expect(server.liveSubscriptions().size).toBe(0);
  });
});

describe("GD-020 보호자: 실시간 보기", () => {
  it("'실시간 보기'를 누르면 같은 구독과 스켈레톤 보기를 쓴다", async () => {
    const { server, incident } = await openGuardian({ liveInSec: 6 * 60 });
    expect(server.liveSubscriptions().size).toBe(0);
    fireEvent.click(within(liveCard("실시간 보기")).getByRole("button", { name: "실시간 보기" }));
    await waitFor(() => expect(server.liveSubscriptions().get(incident.id)).toMatch(/^mock-ticket-/));
    act(() => server.emitFrame(frameOf(incident.id, CAMERA_1)));
    const view = await within(liveCard("실시간 보기")).findByLabelText("실시간 스켈레톤");
    expect(within(view).getByText("마지막 수신 0초 전")).toBeTruthy();
    expect(within(view).getByRole("img", { name: "카메라 1 관절 움직임" })).toBeTruthy();
  });
});

describe("영상 끊김 시 스켈레톤 전환 (F-LIVE-04)", () => {
  function renderView(video: { link: { status: "CONNECTED" } | { status: "DISCONNECTED"; sinceMs: number } | { status: "NONE" }; nowMs: number }) {
    const harness = createHarness();
    const client = new QueryClient();
    const ui = (nowMs: number, link: typeof video.link) => (
      <QueryClientProvider client={client}>
        <SessionProvider services={harness.services}>
          <LiveSkeletonView incidentId="20000000-0000-4000-8000-000000000001" wsTicket={null} renewTicket={() => {}} nowMs={nowMs} video={{ link, node: <div>영상 화면</div> }} />
        </SessionProvider>
      </QueryClientProvider>
    );
    const view = render(ui(video.nowMs, video.link));
    return { rerender: (nowMs: number, link: typeof video.link) => view.rerender(ui(nowMs, link)) };
  }
  const notice = "영상 연결이 끊겨 스켈레톤으로 표시 중";

  it("영상이 연결돼 있으면 영상을 보이고 안내 문구는 없다", () => {
    renderView({ link: { status: "CONNECTED" }, nowMs: T0 });
    expect(screen.getByText("영상 화면")).toBeTruthy();
    expect(screen.queryByText(notice)).toBeNull();
  });

  it("5초 이상 끊기면 스켈레톤과 안내 문구로 바뀌고, 영상이 돌아오면 다시 영상이다", () => {
    const view = renderView({ link: { status: "DISCONNECTED", sinceMs: T0 }, nowMs: T0 + 4_999 });
    expect(screen.getByText("영상 화면")).toBeTruthy();
    expect(screen.queryByText(notice)).toBeNull();

    view.rerender(T0 + 5_000, { status: "DISCONNECTED", sinceMs: T0 });
    expect(screen.queryByText("영상 화면")).toBeNull();
    expect(screen.getByText(notice)).toBeTruthy();
    expect(screen.getByLabelText("실시간 스켈레톤").closest("[hidden]")).toBeNull();

    view.rerender(T0 + 6_000, { status: "CONNECTED" });
    expect(screen.getByText("영상 화면")).toBeTruthy();
    expect(screen.queryByText(notice)).toBeNull();
  });

  it("영상이 없으면(미동의·기능 꺼짐) 처음부터 스켈레톤만 보이고 끊김 문구는 없다", () => {
    renderView({ link: { status: "NONE" }, nowMs: T0 });
    expect(screen.queryByText("영상 화면")).toBeNull();
    expect(screen.queryByText(notice)).toBeNull();
    expect(screen.getByLabelText("실시간 스켈레톤")).toBeTruthy();
  });
});
