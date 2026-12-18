// 이슈 #178 완료 조건(ST-020·ST-031 타임라인, 메모의 출처 `[입력]`)을 화면에서 확인합니다 (mock 서버 연결).
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { INCIDENT_SCENARIOS } from "../../mocks/incidentScenarios.js";
import type { MockIncidentInit } from "../../mocks/mockServer.js";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

async function openIncident(init: MockIncidentInit) {
  const harness = createHarness();
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-S01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "홈" });
  await waitFor(() => expect(harness.server.realtimeSubscribers()).toBeGreaterThan(0));
  const incident = harness.server.incidents.create({ silent: true, ...init });
  act(() => void router.navigate!(`/incidents/${incident.id}`));
  return incident;
}

describe("사건 타임라인(이슈 178)", () => {
  it("ST-020은 접힌 타임라인에 자동 기록을 `[자동]`으로 보이고, 메모를 저장하면 `[입력]` 줄이 더해진다", async () => {
    await openIncident(INCIDENT_SCENARIOS.acting);
    await screen.findByRole("heading", { name: "사건 대응" });
    const list = await screen.findByRole("list", { name: "사건 타임라인", hidden: true });
    expect(within(list).getAllByText("[자동]", { exact: true }).length).toBeGreaterThan(0);
    expect(within(list).queryByText("[입력]")).toBeNull();
    fireEvent.change(screen.getByLabelText("메모 추가"), { target: { value: "14:35 전화, 미수신" } });
    fireEvent.click(screen.getByRole("button", { name: "메모 저장" }));
    expect(await screen.findByText("메모 · 14:35 전화, 미수신")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "사건 타임라인", hidden: true })).getByText("[입력]")).toBeTruthy();
  });

  it("ST-031은 끝난 사건에도 타임라인과 메모 추가를 둔다(사건 보고서 보완 전에 한 일을 적음)", async () => {
    await openIncident(INCIDENT_SCENARIOS.record);
    await screen.findByRole("heading", { name: "사건 기록" });
    expect(await screen.findByRole("list", { name: "사건 타임라인" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("메모 추가"), { target: { value: "16:10 보호자 다시 통화" } });
    fireEvent.click(screen.getByRole("button", { name: "메모 저장" }));
    expect(await screen.findByText("메모 · 16:10 보호자 다시 통화")).toBeTruthy();
  });
});
