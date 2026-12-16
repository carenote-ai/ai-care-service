// 알림을 누르면 그 사건의 ST-020으로 가고, 알림 ID가 라우터 상태로 넘어간다(#125 할 일 3번). 앱이 꺼져 있다가 켜진 경우는 세션 확인이 끝난 뒤에 간다.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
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
        <MemoryRouter initialEntries={["/"]}>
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

  it("앱이 꺼져 있다가 알림으로 켜졌으면(세션 확인 중에 누름이 와도) 확인이 끝난 뒤 그 화면으로 간다", async () => {
    await setup("TEST-S01", true);
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(`/incidents/${INCIDENT} {"notificationId":"${NOTIF}"}`));
  });

  it("보호자는 GD-020 주소로 간다", async () => {
    await setup("TEST-G01", true);
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(`/gd/incidents/${INCIDENT} {"notificationId":"${NOTIF}"}`));
  });

  it("문서 추출 알림은 기록 주소로, 추출 실패(기록 없음)면 `CW-030`으로 간다", async () => {
    const s = await setup("TEST-S01", false);
    await new Promise((r) => setTimeout(r, 30));
    s.send({ notificationId: NOTIF, type: "DOCUMENT_EXTRACTED", visitLogId: INCIDENT });
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(`/visit-logs/${INCIDENT} null`));
    s.send({ notificationId: NOTIF, type: "DOCUMENT_EXTRACTED", visitLogId: null });
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/cw/pdf null"));
  });
});
