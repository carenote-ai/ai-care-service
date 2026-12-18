// 이슈 #185 완료 조건을 화면에서 확인합니다: 열람 토큰의 `video`가 있으면 LiveKit 방에 붙어 카메라별 영상을 보이고 카메라를 바꾸며,
// `video`가 없으면(영상 미동의) 영상 영역 자체가 없습니다. 영상이 끊기면 `live.video_fallback_sec`초 뒤 스켈레톤으로 바뀝니다(F-LIVE-04).
// LiveKit 연결은 가짜(`ConnectVideoRoom`)로 바꿉니다. 실제 미디어 서버와의 시청은 사람 확인입니다(PR 본문).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveVideoToken } from "@ai-care/contracts";
import { LIVE_VIDEO_FALLBACK_SEC } from "../../config/env.js";
import { SessionProvider } from "../../session/SessionProvider.js";
import { createHarness } from "../../testing/renderApp.js";
import { LiveSkeletonView } from "./LiveSkeletonView.js";
import { deviceIdOfIdentity, type ConnectVideoRoom, type VideoCamera, type VideoRoomHandlers } from "./videoRoom.js";

const T0 = Date.parse("2026-12-08T05:00:00Z");
const INCIDENT = "20000000-0000-4000-8000-000000000001";
const CAMERA_1 = "40000000-0000-4000-8000-000000000001";
const CAMERA_2 = "40000000-0000-4000-8000-000000000002";
const ACCESS: LiveVideoToken = { url: "wss://media.example.test", roomName: `incident-${INCIDENT}`, token: "view-only-1" };
const FALLBACK_TEXT = "영상 연결이 끊겨 스켈레톤으로 표시 중";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** 가짜 LiveKit 연결. 연결할 때마다 받은 접속 정보와 이벤트 처리기를 남깁니다. */
function fakeRoom() {
  const calls: { access: { url: string; token: string }; handlers: VideoRoomHandlers; closed: boolean }[] = [];
  const connect: ConnectVideoRoom = (access, handlers) => {
    const call = { access, handlers, closed: false };
    calls.push(call);
    return { close: () => void (call.closed = true) };
  };
  const last = () => calls[calls.length - 1]!;
  return { connect, calls, last };
}

function camera(deviceId: string) {
  const attached: HTMLVideoElement[] = [];
  const cam: VideoCamera & { attached: HTMLVideoElement[] } = {
    deviceId,
    attached,
    attach: (el) => void attached.push(el),
    detach: (el) => void attached.splice(attached.indexOf(el), 1),
  };
  return cam;
}

function renderView(props: { access: LiveVideoToken | null; connect: ConnectVideoRoom; names?: ReadonlyMap<string, string> }) {
  const harness = createHarness();
  const client = new QueryClient();
  const ui = (access: LiveVideoToken | null, nowMs: number) => (
    <QueryClientProvider client={client}>
      <SessionProvider services={harness.services}>
        <LiveSkeletonView
          incidentId={INCIDENT}
          wsTicket={null}
          renewTicket={() => {}}
          nowMs={nowMs}
          cameraNames={props.names}
          videoAccess={access}
          connectVideo={props.connect}
        />
      </SessionProvider>
    </QueryClientProvider>
  );
  const view = render(ui(props.access, T0));
  return { rerender: (access: LiveVideoToken | null, nowMs: number) => view.rerender(ui(access, nowMs)) };
}

describe("실시간 영상 (F-LIVE-03)", () => {
  it("영상 접속 정보가 없으면(영상 미동의) 방에 붙지 않고 영상 영역이 없다", () => {
    const room = fakeRoom();
    renderView({ access: null, connect: room.connect });
    expect(room.calls).toHaveLength(0);
    expect(screen.queryByLabelText("실시간 영상")).toBeNull();
    expect(screen.queryByText("저장되지 않는 실시간 영상")).toBeNull();
    expect(screen.getByLabelText("실시간 스켈레톤")).toBeTruthy();
  });

  it("시청 토큰으로 방에 붙고 '저장되지 않는 실시간 영상'을 보이며, 녹화·캡처·내려받기 단추가 없다", () => {
    const room = fakeRoom();
    renderView({ access: ACCESS, connect: room.connect });
    expect(room.calls.map((c) => c.access)).toEqual([{ url: ACCESS.url, token: ACCESS.token }]);
    const area = screen.getByLabelText("실시간 영상");
    expect(within(area).getByText("저장되지 않는 실시간 영상")).toBeTruthy();
    expect(within(area).getByText("영상을 기다리는 중입니다")).toBeTruthy();
    expect(within(area).queryAllByRole("button")).toHaveLength(0);
    const video = area.querySelector("video")!;
    expect(video.getAttribute("controlslist")).toContain("nodownload");
    expect(video.hasAttribute("controls")).toBe(false);
    expect(video.muted).toBe(true);
  });

  it("카메라가 여러 대면 사건 상세의 이름으로 탭을 보이고, 탭을 바꾸면 그 카메라의 영상을 붙인다", () => {
    const room = fakeRoom();
    renderView({ access: ACCESS, connect: room.connect, names: new Map([[CAMERA_1, "거실"], [CAMERA_2, "침실"]]) });
    const living = camera(CAMERA_1);
    const bedroom = camera(CAMERA_2);
    act(() => room.last().handlers.onCameras([living, bedroom]));

    const area = screen.getByLabelText("실시간 영상");
    const tabs = within(area).getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["거실", "침실"]);
    expect(living.attached).toHaveLength(1);
    expect(bedroom.attached).toHaveLength(0);

    fireEvent.click(tabs[1]!);
    expect(living.attached).toHaveLength(0);
    expect(bedroom.attached).toHaveLength(1);
    expect(within(area).getByLabelText("침실 영상")).toBeTruthy();
  });

  it("이름을 모르면 '카메라 n'이고, 카메라가 하나면 탭 없이 영상만 보인다", () => {
    const room = fakeRoom();
    renderView({ access: ACCESS, connect: room.connect });
    act(() => room.last().handlers.onCameras([camera(CAMERA_1)]));
    const area = screen.getByLabelText("실시간 영상");
    expect(within(area).queryAllByRole("tab")).toHaveLength(0);
    expect(within(area).getByLabelText("카메라 1 영상")).toBeTruthy();
  });

  it("영상이 끊긴 지 live.video_fallback_sec초가 되면 스켈레톤으로 바뀌고, 카메라 영상이 돌아오면 다시 영상이다", () => {
    const room = fakeRoom();
    const view = renderView({ access: ACCESS, connect: room.connect });
    act(() => room.last().handlers.onCameras([camera(CAMERA_1)]));
    expect(screen.queryByText(FALLBACK_TEXT)).toBeNull();

    act(() => {
      vi.setSystemTime(T0 + 1_000);
      room.last().handlers.onDisconnected(false);
    });
    view.rerender(ACCESS, T0 + 1_000 + LIVE_VIDEO_FALLBACK_SEC * 1000 - 1);
    expect(screen.queryByText(FALLBACK_TEXT)).toBeNull();
    view.rerender(ACCESS, T0 + 1_000 + LIVE_VIDEO_FALLBACK_SEC * 1000);
    expect(screen.getByText(FALLBACK_TEXT)).toBeTruthy();
    expect(screen.queryByLabelText("실시간 영상")).toBeNull();

    act(() => {
      room.last().handlers.onReconnected();
    });
    view.rerender(ACCESS, T0 + 20_000);
    expect(screen.queryByText(FALLBACK_TEXT)).toBeNull();
    expect(screen.getByLabelText("실시간 영상")).toBeTruthy();
  });

  it("처음부터 붙지 못하면 시작한 때부터 재어 스켈레톤으로 바꾸고, live.video_fallback_sec초 뒤 다시 붙어 본다", () => {
    const room = fakeRoom();
    const view = renderView({ access: ACCESS, connect: room.connect });
    act(() => room.last().handlers.onDisconnected(true));
    view.rerender(ACCESS, T0 + LIVE_VIDEO_FALLBACK_SEC * 1000);
    expect(screen.getByText(FALLBACK_TEXT)).toBeTruthy();

    act(() => void vi.advanceTimersByTime(LIVE_VIDEO_FALLBACK_SEC * 1000));
    expect(room.calls).toHaveLength(2);
    expect(room.calls[0]!.closed).toBe(true);
    act(() => room.last().handlers.onCameras([camera(CAMERA_1)]));
    view.rerender(ACCESS, T0 + LIVE_VIDEO_FALLBACK_SEC * 2000);
    expect(screen.queryByText(FALLBACK_TEXT)).toBeNull();
  });

  it("같은 방의 새 토큰(열람 토큰을 다시 받음)으로는 다시 붙지 않고, 화면이 닫히면 연결을 닫는다", () => {
    const room = fakeRoom();
    const view = renderView({ access: ACCESS, connect: room.connect });
    view.rerender({ ...ACCESS, token: "view-only-2" }, T0 + 1_000);
    expect(room.calls).toHaveLength(1);
    view.rerender(null, T0 + 2_000);
    expect(room.calls[0]!.closed).toBe(true);
    expect(screen.queryByLabelText("실시간 영상")).toBeNull();
  });

  it("송출 참가자 이름(publisher:<기기 ID>)에서만 카메라 번호를 읽는다", () => {
    expect(deviceIdOfIdentity(`publisher:${CAMERA_1}`)).toBe(CAMERA_1);
    expect(deviceIdOfIdentity(`viewer:${CAMERA_1}:abc`)).toBeNull();
    expect(deviceIdOfIdentity("publisher:")).toBeNull();
  });
});
