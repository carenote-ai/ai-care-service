// 이슈 1070(F-ESC-10 "상태를 볼 수 없음"의 "상태 확인됨"): 띠 → 버튼 → 확인 창 → 서버 호출을 화면에서 확인합니다.
// 서버(이슈 129)는 mock입니다. 체인을 멈추는 서버 쪽 판단은 backend 시험이 실제 DB로 확인합니다.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { INCIDENT_SCENARIOS } from "../../mocks/incidentScenarios.js";
import type { MockIncidentInit } from "../../mocks/mockServer.js";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";
import { STATE_CONFIRM_TEXT } from "./useStateConfirmFlow.js";
import { UNOBSERVED_BAND_TEXT } from "./view.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

async function openResponse(init: MockIncidentInit) {
  const harness = createHarness();
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-S01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "홈" });
  const incident = harness.server.incidents.create({ silent: true, ...init });
  act(() => void router.navigate!(`/incidents/${incident.id}`));
  return { server: harness.server, incident };
}

const UNOBSERVED: MockIncidentInit = { ...INCIDENT_SCENARIOS.active, timer: "UNOBSERVED", dueInSec: 40 };
const confirmButton = () => screen.queryByRole("button", { name: "상태 확인됨" });

describe("ST-020 상태를 볼 수 없음", () => {
  it("띠와 '상태 확인됨' 버튼을 보이고, 조치 버튼은 그대로 둔다", async () => {
    await openResponse(UNOBSERVED);
    expect(await screen.findByText(UNOBSERVED_BAND_TEXT)).toBeTruthy();
    expect(confirmButton()).not.toBeNull();
    expect(screen.getByRole("button", { name: /119 신고/ })).toBeTruthy();
  });

  it("상태를 볼 수 없음이 아닌 사건에는 띠와 버튼이 없다", async () => {
    await openResponse(INCIDENT_SCENARIOS.active);
    await screen.findByRole("button", { name: /119 신고/ });
    expect(screen.queryByText(UNOBSERVED_BAND_TEXT)).toBeNull();
    expect(confirmButton()).toBeNull();
  });

  it("확인 창을 거쳐 서버에 보내고, 멈췄다는 안내를 보이며 띠가 사라진다", async () => {
    const { server, incident } = await openResponse(UNOBSERVED);
    fireEvent.click(await screen.findByRole("button", { name: "상태 확인됨" }));
    const dialog = await screen.findByRole("dialog", { name: "상태 확인됨" });
    expect(within(dialog).getByText(STATE_CONFIRM_TEXT)).toBeTruthy();
    // 창을 열기만 해서는 보내지 않습니다.
    expect(server.requests.some((r) => r.path.endsWith("/state-confirmations"))).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "상태 확인됨" }));
    expect(await screen.findByText(/^담당자가 상태를 확인했습니다\(\d{1,2}:\d{2}\)\. 119 자동 신고를 멈췄습니다$/)).toBeTruthy();
    expect(server.requests.filter((r) => r.path === `/incidents/${incident.id}/state-confirmations`)).toHaveLength(1);
    await waitFor(() => expect(screen.queryByText(UNOBSERVED_BAND_TEXT)).toBeNull());
    expect(screen.queryByText("움직임이 다시 확인되었습니다")).toBeNull();
  });

  it("창에서 취소하면 보내지 않는다", async () => {
    const { server } = await openResponse(UNOBSERVED);
    fireEvent.click(await screen.findByRole("button", { name: "상태 확인됨" }));
    const dialog = await screen.findByRole("dialog", { name: "상태 확인됨" });
    fireEvent.click(within(dialog).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "상태 확인됨" })).toBeNull());
    expect(server.requests.some((r) => r.path.endsWith("/state-confirmations"))).toBe(false);
  });
});
