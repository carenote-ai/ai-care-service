// 이슈 #128: 긴급 창의 카드가 서버 템플릿 문구(`GET /notifications/{id}`)를 그대로 보입니다. 서버는 mock이고 문구 모양은 서버 템플릿(STEP_FALL·GUARDIAN_FALL)과 같습니다.
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, renderApp } from "../../testing/renderApp.js";

const T0 = Date.parse("2026-12-08T05:00:00Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
});

async function openAs(loginId: string) {
  const harness = createHarness();
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: loginId === "TEST-G01" ? "보호자 홈" : "홈" });
  await waitFor(() => expect(harness.server.realtimeSubscribers()).toBeGreaterThan(0));
  return harness.server;
}

const card = async () => within(await screen.findByRole("alertdialog", { name: /긴급 알림|확인이 필요합니다/ })).findByRole("article");

describe("긴급 창 카드가 서버에서 받은 알림 문구를 보인다 (이슈 128)", () => {
  it("담당자: 로그인 뒤 알림 문구를 서버에서 받아 카드에 그대로 보인다", async () => {
    const server = await openAs("TEST-S01");
    const incident = server.incidents.create({ type: "FALL", dueInSec: 42, camera: "거실" });
    const article = await card();
    expect(await within(article).findByText("거실 · 14:00 감지. 지금 확인해 주세요.")).toBeTruthy();
    expect(server.notificationContentRequests).toEqual([incident.myNotificationId]);
  });

  it("보호자: 서버 문구(상황·담당자에게 알렸음·119 안내)가 보이고 카메라 위치는 없다", async () => {
    const server = await openAs("TEST-G01");
    server.incidents.create({ type: "FALL", camera: "거실", guardian: { isAlertEnabled: true }, push: true });
    const article = await card();
    expect(await within(article).findByText("14:00에 낙상이 의심됩니다. 담당자에게 알렸습니다. 응급 시 직접 119에 신고하세요.")).toBeTruthy();
    expect(within(article).queryByText(/거실/)).toBeNull();
  });

  it("문구를 받지 못해도 카드와 확인하기는 그대로 보인다", async () => {
    const server = await openAs("TEST-S01");
    server.failNextNotificationContent(5);
    server.incidents.create({ type: "FALL", dueInSec: 42, camera: "거실" });
    const article = await card();
    await waitFor(() => expect(server.notificationContentRequests.length).toBeGreaterThan(0));
    expect(within(article).getByRole("button", { name: "확인하기" })).toBeTruthy();
    expect(within(article).queryByText(/지금 확인해 주세요/)).toBeNull();
  });

  it("문구를 기기에 저장하지 않는다", async () => {
    const server = await openAs("TEST-S01");
    server.incidents.create({ type: "FALL", dueInSec: 42, camera: "거실" });
    await within(await card()).findByText(/지금 확인해 주세요/);
    const stored = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
    expect(stored).not.toContain("지금 확인해 주세요");
  });
});
