// 알림을 누르면 그 사건의 ST-020으로 가고, 알림 ID가 라우터 상태로 넘어간다(#125 할 일 3번). 앱이 꺼져 있다가 켜진 경우는 세션 확인이 끝난 뒤에 간다.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../App.js";
import { SessionProvider } from "../session/SessionProvider.js";
import { createHarness } from "../testing/renderApp.js";
import { PushTapNavigator } from "./PushTapNavigator.js";
import type { NotificationTap, PushSource } from "./types.js";

afterEach(cleanup);

const NOTIF = "30000000-0000-4000-8000-000000000001";
const INCIDENT = "20000000-0000-4000-8000-000000000001";

function Where() {
  const location = useLocation();
  return <p data-testid="where">{`${location.pathname} ${JSON.stringify(location.state)}`}</p>;
}

async function setup(loginId: string | null, tapAtStart: boolean) {
  const h = createHarness();
  if (loginId) await h.services.session.login(loginId, "x");
  let emit: ((tap: NotificationTap) => void) | null = null;
  const push: PushSource = {
    subscribe: () => () => {},
    onNotificationTap(listener) {
      emit = listener;
      // 앱이 꺼져 있다가 알림으로 켜지면 듣기를 거는 즉시 쌓여 있던 누름이 옵니다(플러그인이 retain).
      if (tapAtStart) listener({ notificationId: NOTIF, incidentId: INCIDENT });
      return () => {};
    },
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SessionProvider services={{ ...h.services, push }}>
        <MemoryRouter initialEntries={["/home"]}>
          <PushTapNavigator />
          <Routes>
            <Route path="*" element={<Where />} />
          </Routes>
        </MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
  return { tap: () => emit?.({ notificationId: NOTIF, incidentId: INCIDENT }), send: (tap: NotificationTap) => emit?.(tap) };
}

describe("PushTapNavigator", () => {
  it("담당자가 알림을 누르면 ST-020 주소로 가며 알림 ID를 상태로 넘긴다", async () => {
    const s = await setup("TEST-S01", false);
    await waitFor(() => expect(screen.getByTestId("where")).toBeTruthy());
    await new Promise((r) => setTimeout(r, 30));
    s.tap();
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(`/incidents/${INCIDENT} {"notificationId":"${NOTIF}"}`));
  });

  it("알림 종류를 상태로 넘겨 사건 화면이 닫은 뒤 확인·도착 확인 버튼을 열게 한다(이슈 136)", async () => {
    const s = await setup("TEST-S01", false);
    await new Promise((r) => setTimeout(r, 30));
    s.send({ notificationId: NOTIF, incidentId: INCIDENT, notificationType: "DISPATCH_CHECK" });
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe(`/incidents/${INCIDENT} {"notificationId":"${NOTIF}","notificationType":"DISPATCH_CHECK"}`),
    );
  });

  it("긴급 알림의 대상자 번호를 상태로 넘겨 서버가 꺼졌을 때 CM-090이 찾게 한다", async () => {
    const s = await setup("TEST-S01", false);
    await new Promise((r) => setTimeout(r, 30));
    const recipientId = "33333333-3333-4333-8333-333333333333";
    s.send({ notificationId: NOTIF, incidentId: INCIDENT, recipientId });
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe(`/incidents/${INCIDENT} {"notificationId":"${NOTIF}","recipientId":"${recipientId}"}`),
    );
  });

  it("묶음 알림(이슈 181)을 누르면 사건 화면이 아니라 역할 홈으로 가며 긴급 창을 열라는 표시를 싣는다", async () => {
    const s = await setup("TEST-S01", false);
    await new Promise((r) => setTimeout(r, 30));
    s.send({ notificationId: NOTIF, incidentId: INCIDENT, bundle: true });
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe('/cw {"openEmergencyWindow":true}'));
  });

  it("앱이 꺼져 있다가 알림으로 켜졌으면(세션 확인 중에 누름이 와도) 확인이 끝난 뒤 그 화면으로 간다", async () => {
    await setup("TEST-S01", true);
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(`/incidents/${INCIDENT} {"notificationId":"${NOTIF}"}`));
  });

  it("보호자는 GD-020 주소로 간다", async () => {
    await setup("TEST-G01", true);
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(`/gd/incidents/${INCIDENT} {"notificationId":"${NOTIF}"}`));
  });

  it("사건이 없는 그 밖의 알림은 알림함에서 눌렀을 때와 같은 화면으로 간다 (이슈 1072)", async () => {
    const RECIPIENT = "10000000-0000-4000-8000-000000000001";
    const s = await setup("TEST-S01", false);
    await new Promise((r) => setTimeout(r, 30));
    s.send({ notificationId: NOTIF, type: "GENERAL", notificationType: "REPORT_PENDING", reportId: null, visitLogId: null, recipientId: null });
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/sw/reports null"));
    s.send({ notificationId: NOTIF, type: "GENERAL", notificationType: "ASSIGNMENT_CHANGED", reportId: null, visitLogId: null, recipientId: RECIPIENT });
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(`/recipients/${RECIPIENT} null`));
  });

  it("문서 추출 알림은 기록 주소로, 추출 실패(기록 없음)면 `CW-030`으로 간다", async () => {
    const s = await setup("TEST-S01", false);
    await new Promise((r) => setTimeout(r, 30));
    s.send({ notificationId: NOTIF, type: "DOCUMENT_EXTRACTED", visitLogId: INCIDENT });
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(`/visit-logs/${INCIDENT} null`));
    s.send({ notificationId: NOTIF, type: "DOCUMENT_EXTRACTED", visitLogId: null });
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/cw/pdf null"));
  });

  it("입력 기반 규칙 알림(VISIT_FLAG)은 그 기록의 `ST-050` 주소로 간다 (이슈 187)", async () => {
    const s = await setup("TEST-S01", false);
    await new Promise((r) => setTimeout(r, 30));
    s.send({ notificationId: NOTIF, type: "VISIT_FLAG", visitLogId: INCIDENT });
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(`/visit-logs/${INCIDENT} null`));
  });

  // 앱이 꺼져 있다가 알림으로 켜지면 시작 화면(`/`)에서 출발합니다. `main.tsx`처럼 `App`과 함께 그립니다(#124).
  async function coldStart(loginId: string | null) {
    const h = createHarness();
    if (loginId) await h.services.session.login(loginId, "x");
    // 플러그인처럼 쌓인 누름은 한 번만 줍니다. 듣기는 주소가 바뀔 때마다 다시 걸립니다.
    let delivered = false;
    const push: PushSource = {
      subscribe: () => () => {},
      onNotificationTap(listener) {
        if (!delivered) listener({ notificationId: NOTIF, incidentId: INCIDENT });
        delivered = true;
        return () => {};
      },
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionProvider services={{ ...h.services, push }}>
          <MemoryRouter initialEntries={["/"]}>
            <PushTapNavigator />
            <App />
            <Where />
          </MemoryRouter>
        </SessionProvider>
      </QueryClientProvider>,
    );
    return () => screen.getByTestId("where").textContent;
  }

  it("로그인한 채 앱이 꺼져 있다가 알림으로 켜지면 시작 화면의 홈 이동 뒤 사건 화면으로 간다(이슈 124)", async () => {
    const where = await coldStart("TEST-S01");
    // 고정 대기(100ms)는 느린 CI에서 홈(`/cw`)에 머문 채 확인해 실패했습니다. 이동이 끝날 때까지 기다립니다.
    await waitFor(() => expect(where()).toMatch(new RegExp(`^/incidents/${INCIDENT} `)));
  });

  it("로그인이 풀려 있으면 로그인 화면을 거쳐 그 사건 화면으로 간다(이슈 124)", async () => {
    const where = await coldStart(null);
    await waitFor(() => expect(where()).toMatch(new RegExp(`^/login .*/incidents/${INCIDENT}`)));
    fireEvent.change(screen.getByLabelText("로그인 ID"), { target: { value: "TEST-S01" } });
    fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "로그인" }));
    await waitFor(() => expect(where()).toMatch(new RegExp(`^/incidents/${INCIDENT} `)));
  });

  it("서버에 닿지 못해도 시작 화면에 머물지 않고 긴급 알림의 대상자 번호와 함께 사건 주소로 간다(CM-090, 이슈 124)", async () => {
    let down = false;
    let inner: typeof fetch = () => Promise.reject(new TypeError("not ready"));
    const h = createHarness({ fetch: ((...args: Parameters<typeof fetch>) => (down ? Promise.reject(new TypeError("down")) : inner(...args))) as typeof fetch });
    inner = h.server.fetch;
    await h.services.session.login("TEST-S01", "x");
    down = true;
    const recipientId = "33333333-3333-4333-8333-333333333333";
    const push: PushSource = {
      subscribe: () => () => {},
      onNotificationTap(listener) {
        listener({ notificationId: NOTIF, incidentId: INCIDENT, recipientId });
        return () => {};
      },
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionProvider services={{ ...h.services, push }}>
          <MemoryRouter initialEntries={["/"]}>
            <PushTapNavigator />
            <App />
            <Where />
          </MemoryRouter>
        </SessionProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("where").textContent).toContain(`/incidents/${INCIDENT} {"notificationId":"${NOTIF}","recipientId":"${recipientId}"}`));
  });

  it("서버가 닿지 않을 때 담당자 사건 주소로 갔다가 보호자로 확인되면 보호자 사건 화면으로 옮긴다(이슈 124)", async () => {
    const h = createHarness();
    await h.services.session.login("TEST-G01", "x");
    const state = { notificationId: NOTIF, recipientId: "33333333-3333-4333-8333-333333333333" };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionProvider services={h.services}>
          <MemoryRouter initialEntries={[{ pathname: `/incidents/${INCIDENT}`, state }]}>
            <PushTapNavigator />
            <Routes>
              <Route path="*" element={<Where />} />
            </Routes>
          </MemoryRouter>
        </SessionProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(`/gd/incidents/${INCIDENT} ${JSON.stringify(state)}`));
  });
});
