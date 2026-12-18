// 이슈 #171 완료 조건: 3초 길게 누르기, 접수 결과 전 "신고했습니다" 없음, 서버 꺼짐 안내·쌓지 않음, SELF_CHECK 전체 화면, 5초 안 취소, DEVICE_OFFLINE 안내.
// 서버·푸시는 가짜입니다. ID·토큰은 모두 가상 값입니다.
import type { FcmNotificationData } from "@ai-care/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App";
import { createServices } from "../../services";
import { RecipientPhoneProvider } from "../../recipientPhone/RecipientPhoneProvider";
import { RecipientPhoneSession } from "../../recipientPhone/phoneSession";
import { SessionProvider } from "../../session/SessionProvider";
import type { PushSource } from "../../push/index";
import { cameraOffNotice } from "./cameraOff";

const SERVER = "https://api.example.test";
const TOKEN = "test-only-recipient-device-token";
const AT = "2026-12-18T10:00:00+09:00";
const DEVICE_ID = "00000000-0000-4000-8000-000000000a01";
const INCIDENT = "00000000-0000-4000-8000-000000000c01";
const NOTIFICATION = "00000000-0000-4000-8000-000000000d01";

const envelope = (status: number, data: unknown) => new Response(JSON.stringify({ data, meta: { traceId: "t" } }), { status, headers: { "content-type": "application/json" } });
const failure = (status: number, code: string) =>
  new Response(JSON.stringify({ error: { code, message: "가상 오류", details: null, traceId: "00000000-0000-4000-8000-000000000000" } }), { status, headers: { "content-type": "application/json" } });

type Call = { method: string; path: string; body: unknown };

function fakeServer() {
  const state = {
    down: false,
    calls: [] as Call[],
    helpRequest: null as null | { incidentId: string; status: string; cancelRemainingSec: number | null; callResult: "PENDING" | "ACCEPTED" | "FAILED" },
    selfCheck: null as null | { incidentId: string; requestedAt: string },
    merged: false,
    cancelStatus: 200,
    helpFail: 0,
  };
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (state.down) throw new TypeError("network");
    const path = new URL(String(input)).pathname.replace("/api/v1", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    state.calls.push({ method, path, body });
    if (method === "GET" && path === "/recipient-devices/me") {
      return envelope(200, { recipientDeviceId: DEVICE_ID, status: "ACTIVE", registeredAt: AT, serverTime: AT, helpRequest: state.helpRequest, selfCheck: state.selfCheck });
    }
    if (method === "POST" && path === "/help-requests") {
      if (state.helpFail) return failure(state.helpFail, state.helpFail >= 500 ? "INTERNAL_ERROR" : "RATE_LIMITED");
      state.helpRequest = { incidentId: INCIDENT, status: "ESCALATED_119", cancelRemainingSec: state.merged ? null : 5, callResult: "PENDING" };
      return envelope(state.merged ? 200 : 201, { incidentId: INCIDENT, status: "ESCALATED_119", isMerged: state.merged, cancelDeadlineAt: state.merged ? null : "2026-12-18T10:00:05+09:00" });
    }
    if (method === "POST" && path === `/help-requests/${INCIDENT}/cancellation`) {
      if (state.cancelStatus !== 200) return failure(state.cancelStatus, "HELP_REQUEST_NOT_CANCELLABLE");
      state.helpRequest = null;
      return envelope(200, { incidentId: INCIDENT, status: "DISMISSED", closeMethod: "SELF_CONFIRM" });
    }
    if (method === "POST" && path === `/incidents/${INCIDENT}/self-check`) {
      state.selfCheck = null;
      return envelope(200, { incidentId: INCIDENT, status: body.reply === "OK" ? "DISMISSED" : "ESCALATED_119", reply: body.reply, repliedAt: AT });
    }
    return failure(404, "RESOURCE_NOT_FOUND");
  }) as typeof fetch;
  return { state, fetch: fetchFn };
}

function fakePush() {
  const listeners = new Set<(data: FcmNotificationData) => void>();
  const source: PushSource = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { source, emit: (data: FcmNotificationData) => listeners.forEach((l) => l(data)) };
}

async function mount(server: ReturnType<typeof fakeServer>, push = fakePush(), alert = vi.fn()) {
  let token: string | null = TOKEN;
  const phone = new RecipientPhoneSession({
    baseUrl: `${SERVER}/api/v1`,
    serverOrigin: SERVER,
    fetch: server.fetch,
    appVersion: "1.0.0",
    store: { get: () => token, set: (t) => void (token = t), clear: () => void (token = null) },
  });
  const services = createServices({
    fetch: (async () => failure(401, "AUTH_TOKEN_INVALID")) as typeof fetch,
    push: push.source,
    feedback: { alert },
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={["/recipient"]}>
        <RecipientPhoneProvider session={phone}>
          <SessionProvider services={services}>
            <App />
          </SessionProvider>
        </RecipientPhoneProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  return { push, alert };
}

const flush = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
/** 응답 본문 읽기 같은 마이크로태스크가 다 돌도록 짧게 몇 번 돕니다. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await flush(20);
};
const helpButton = () => screen.getByRole("button", { name: /도움 요청/ });
const posts = (server: ReturnType<typeof fakeServer>, path: string) => server.state.calls.filter((c) => c.method === "POST" && c.path === path);

beforeEach(() => {
  vi.useFakeTimers();
  cameraOffNotice.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("RC-010 도움 요청 버튼", () => {
  it("3초 미만으로 누르면 요청이 가지 않고, 3초 누르면 RC-011이 열린다", async () => {
    const server = fakeServer();
    await mount(server);
    fireEvent.pointerDown(helpButton());
    await flush(2500);
    fireEvent.pointerUp(helpButton());
    await flush(1000);
    expect(posts(server, "/help-requests")).toHaveLength(0);

    fireEvent.pointerDown(helpButton());
    await flush(3200);
    await settle();
    expect(posts(server, "/help-requests")).toHaveLength(1);
    expect(screen.getByText("도움을 요청했습니다.")).toBeTruthy();
    expect(screen.getByText("5초 뒤 119에 신고합니다")).toBeTruthy();
  });

  it("누르는 동안 둥근 진행 표시가 차오른다", async () => {
    await mount(fakeServer());
    const ring = screen.getByTestId("hold-progress");
    const before = ring.getAttribute("stroke-dashoffset");
    fireEvent.pointerDown(helpButton());
    await flush(1500);
    expect(Number(ring.getAttribute("stroke-dashoffset"))).toBeLessThan(Number(before));
  });

  it("5초 안에 취소하면 취소 API를 부르고 \"취소했습니다\" 뒤 RC-010으로 돌아간다", async () => {
    const server = fakeServer();
    await mount(server);
    fireEvent.pointerDown(helpButton());
    await flush(3200);
    await settle();
    await flush(2000);
    expect(screen.getByText("3초 뒤 119에 신고합니다")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "취소" }));
    await flush(0);
    expect(posts(server, `/help-requests/${INCIDENT}/cancellation`)).toHaveLength(1);
    expect(screen.getByText("취소했습니다")).toBeTruthy();
    await flush(3000);
    expect(screen.getByText("도움이 필요하면 버튼을 3초 동안 누르세요")).toBeTruthy();
  });

  it("접수 결과가 오기 전에는 \"신고했습니다\"가 보이지 않고, 접수되면 보인다", async () => {
    const server = fakeServer();
    await mount(server);
    fireEvent.pointerDown(helpButton());
    await flush(3200);
    await settle();
    await flush(6000); // 취소 시간이 지남
    expect(screen.queryByText(/119에 신고했습니다/)).toBeNull();
    expect(screen.getByText("119 접수를 확인하고 있습니다")).toBeTruthy();
    server.state.helpRequest = { incidentId: INCIDENT, status: "ESCALATED_119", cancelRemainingSec: null, callResult: "ACCEPTED" };
    await flush(2500);
    expect(screen.getByText("119에 신고했습니다. 담당자와 보호자에게 알렸습니다.")).toBeTruthy();
  });

  it("진행 중인 사건에 합쳐진 요청은 취소 창 없이 접수를 기다린다", async () => {
    const server = fakeServer();
    server.state.merged = true;
    await mount(server);
    fireEvent.pointerDown(helpButton());
    await flush(3200);
    await settle();
    expect(screen.queryByRole("button", { name: "취소" })).toBeNull();
    expect(screen.getByText("119 접수를 확인하고 있습니다")).toBeTruthy();
  });

  it("서버에 닿지 않으면 119 전화 안내를 보이며 같은 요청을 다시 시도하고, 닫으면 쌓인 요청이 나가지 않는다", async () => {
    const server = fakeServer();
    await mount(server);
    server.state.down = true;
    fireEvent.pointerDown(helpButton());
    await flush(3200);
    await settle();
    expect(screen.getByText("연결되지 않습니다. 119에 직접 전화하세요.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "119에 전화" }).getAttribute("href")).toBe("tel:119");
    expect(posts(server, "/help-requests")).toHaveLength(0); // 닿지 않아 서버에 기록된 것 없음

    // 다시 시도하는 요청은 같은 clientRequestId입니다. 서버가 켜진 뒤에도 닫으면 나가지 않습니다.
    const ids = new Set<string>();
    const original = server.fetch;
    server.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input).endsWith("/help-requests")) ids.add(JSON.parse(String(init.body)).clientRequestId);
      return original(input, init);
    }) as typeof fetch;
    fireEvent.click(screen.getByRole("button", { name: "닫기" }));
    server.state.down = false;
    await flush(10000);
    expect(posts(server, "/help-requests")).toHaveLength(0);
    expect(screen.getByText("도움이 필요하면 버튼을 3초 동안 누르세요")).toBeTruthy();
  });

  it("서버가 켜지면 안내를 보이는 동안 다시 시도한 요청은 한 번만 나간다", async () => {
    const server = fakeServer();
    await mount(server);
    server.state.down = true;
    fireEvent.pointerDown(helpButton());
    await flush(3200);
    await settle();
    expect(screen.getByText("연결되지 않습니다. 119에 직접 전화하세요.")).toBeTruthy();
    server.state.down = false;
    await flush(3200);
    expect(posts(server, "/help-requests")).toHaveLength(1);
    expect(screen.getByText(/초 뒤 119에 신고합니다/)).toBeTruthy();
  });
  it("서버가 5xx로 답하면 다시 시도하고, 4xx로 거절하면 다시 보내지 않는다", async () => {
    const server = fakeServer();
    await mount(server);
    server.state.helpFail = 503;
    fireEvent.pointerDown(helpButton());
    await flush(3200);
    await settle();
    expect(screen.getByText("연결되지 않습니다. 119에 직접 전화하세요.")).toBeTruthy();
    server.state.helpFail = 0;
    await flush(3200);
    expect(posts(server, "/help-requests")).toHaveLength(2); // 503 한 번, 다시 시도한 요청 한 번
    expect(screen.getByText(/초 뒤 119에 신고합니다/)).toBeTruthy();
  });

  it("4xx로 거절당하면 다시 보내지 않는다", async () => {
    const server = fakeServer();
    server.state.helpFail = 429;
    let count = 0;
    const original = server.fetch;
    server.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input).endsWith("/help-requests")) count += 1;
      return original(input, init);
    }) as typeof fetch;
    await mount(server);
    fireEvent.pointerDown(helpButton());
    await flush(3200);
    await settle();
    await flush(10000);
    expect(count).toBe(1);
  });

  it("\"확인\"으로 닫은 신고 안내는 앱이 앞으로 돌아와도 다시 뜨지 않는다", async () => {
    const server = fakeServer();
    await mount(server);
    fireEvent.pointerDown(helpButton());
    await flush(3200);
    await settle();
    await flush(6000);
    server.state.helpRequest = { incidentId: INCIDENT, status: "ESCALATED_119", cancelRemainingSec: null, callResult: "ACCEPTED" };
    await flush(2500);
    fireEvent.click(screen.getByRole("button", { name: "확인" }));
    await flush(0);
    expect(screen.getByText("도움이 필요하면 버튼을 3초 동안 누르세요")).toBeTruthy();
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await settle();
    expect(screen.queryByText(/119에 신고했습니다/)).toBeNull();
    expect(screen.getByText("도움이 필요하면 버튼을 3초 동안 누르세요")).toBeTruthy();
  });
});

describe("RC-020 본인 확인", () => {
  it("SELF_CHECK 푸시를 받으면 소리·진동과 함께 화면 전체를 덮고, \"괜찮아요\"로 답한 뒤 사건이 끝나면 닫힌다", async () => {
    const server = fakeServer();
    const { push, alert } = await mount(server);
    server.state.selfCheck = { incidentId: INCIDENT, requestedAt: AT };
    act(() => push.emit({ notificationId: NOTIFICATION, type: "SELF_CHECK", channel: "EMERGENCY", incidentId: INCIDENT }));
    expect(screen.getByRole("alertdialog", { name: "넘어지셨나요?" })).toBeTruthy();
    expect(alert).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "괜찮아요" }));
    await flush(0);
    expect(posts(server, `/incidents/${INCIDENT}/self-check`)[0]?.body).toEqual({ reply: "OK" });
    expect(screen.getByText("담당자에게 알렸습니다")).toBeTruthy();
    await flush(5000);
    expect(screen.queryByRole("alertdialog", { name: "넘어지셨나요?" })).toBeNull();
  });

  it("\"도와주세요\"는 HELP로 답한다", async () => {
    const server = fakeServer();
    const { push } = await mount(server);
    server.state.selfCheck = { incidentId: INCIDENT, requestedAt: AT };
    act(() => push.emit({ notificationId: NOTIFICATION, type: "SELF_CHECK", channel: "EMERGENCY", incidentId: INCIDENT }));
    fireEvent.click(screen.getByRole("button", { name: "도와주세요" }));
    await flush(0);
    expect(posts(server, `/incidents/${INCIDENT}/self-check`)[0]?.body).toEqual({ reply: "HELP" });
  });

  it("알림을 놓쳐도 앱을 열었을 때 답 없는 본인 확인이 있으면 화면이 뜬다", async () => {
    const server = fakeServer();
    server.state.selfCheck = { incidentId: INCIDENT, requestedAt: AT };
    await mount(server);
    expect(screen.getByRole("alertdialog", { name: "넘어지셨나요?" })).toBeTruthy();
  });

  it("답하지 않아도 사건이 끝나면 화면이 닫힌다", async () => {
    const server = fakeServer();
    server.state.selfCheck = { incidentId: INCIDENT, requestedAt: AT };
    await mount(server);
    server.state.selfCheck = null;
    await flush(2500);
    expect(screen.queryByRole("alertdialog", { name: "넘어지셨나요?" })).toBeNull();
  });
});

describe("RC-010 카메라 꺼짐 안내", () => {
  it("DEVICE_OFFLINE 푸시를 받으면 보이고, 앱이 뒤로 갔다 돌아오면 보이지 않는다", async () => {
    const server = fakeServer();
    const { push } = await mount(server);
    expect(screen.queryByText(/카메라가 꺼졌습니다/)).toBeNull();
    act(() => push.emit({ notificationId: NOTIFICATION, type: "DEVICE_OFFLINE", channel: "GENERAL" }));
    expect(screen.getByText(/카메라가 꺼졌습니다. 충전기를 확인해 주세요/)).toBeTruthy();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(screen.queryByText(/카메라가 꺼졌습니다/)).toBeNull();
  });
});
