// 이슈 #125 완료 조건: 같은 알림이 FCM과 WebSocket으로 모두 와도 긴급 창은 한 번만 뜬다(카드가 하나이고 같은 알림 ID는 한 번만 처리).
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, renderApp } from "../testing/renderApp.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

async function openAsCareWorker() {
  const harness = createHarness();
  const view = renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-S01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "홈" });
  await waitFor(() => expect(harness.server.realtimeSubscribers()).toBeGreaterThan(0));
  return { ...view, harness, server: harness.server };
}

const dialogs = () => screen.queryAllByRole("alertdialog", { name: "긴급 알림" });
const cards = () => within(screen.getByRole("alertdialog", { name: "긴급 알림" })).getAllByRole("article");
const NOTIF = "30000000-0000-4000-8000-0000000000aa";

describe("같은 사건이 WebSocket과 FCM으로 모두 올 때", () => {
  it("WebSocket이 먼저여도 창은 하나, 카드는 하나이고 같은 알림 ID를 다시 보내도 늘지 않는다", async () => {
    const { server, harness } = await openAsCareWorker();
    let incidentId = "";
    act(() => {
      incidentId = server.incidents.create({}).id; // WebSocket INCIDENT_UPDATED(isNew)
    });
    await waitFor(() => expect(cards()).toHaveLength(1));
    const push = { notificationId: NOTIF, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId } as const;
    act(() => server.emitPush(push));
    act(() => server.emitPush(push));
    await new Promise((r) => setTimeout(r, 30));
    expect(dialogs()).toHaveLength(1);
    expect(cards()).toHaveLength(1);
    expect(harness.feedback.alerts).toBe(1); // 소리·진동은 WebSocket이 알릴 때 한 번
  });

  it("FCM이 먼저여도 창은 하나, 카드는 하나이고 소리는 한 번이다", async () => {
    const { server, harness } = await openAsCareWorker();
    const incident = server.incidents.create({ silent: true });
    act(() => server.emitPush({ notificationId: NOTIF, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId: incident.id }));
    await waitFor(() => expect(cards()).toHaveLength(1));
    act(() => server.incidents.update(incident.id, { status: "NOTIFYING_1ST" })); // 뒤따르는 WebSocket 알림
    await new Promise((r) => setTimeout(r, 30));
    expect(dialogs()).toHaveLength(1);
    expect(cards()).toHaveLength(1);
    expect(harness.feedback.alerts).toBe(1);
  });
});
