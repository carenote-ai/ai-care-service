// 이슈 #657: 보호자 사건 공유(GD-020)를 mock 서버와 연결해 확인합니다.
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { MockIncidentInit } from "../../mocks/mockServer.js";
import { createHarness, renderApp } from "../../testing/renderApp.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

async function open(init: MockIncidentInit = {}) {
  const harness = createHarness();
  const incident = harness.server.incidents.create({ recipientName: "홍○○", camera: "거실", guardian: { isAlertEnabled: true }, silent: true, ...init });
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-G01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  const dialog = await screen.findByRole("alertdialog").catch(() => null);
  if (dialog) fireEvent.click(screen.getByRole("button", { name: "확인하기" }));
  else fireEvent.click(await screen.findByRole("button", { name: "상황 보기" }));
  await screen.findByRole("heading", { name: "담당자 대응 현황" });
  return { harness, incident };
}

const stepTexts = () => screen.getAllByRole("listitem").map((li) => li.querySelector("strong")?.textContent);

describe("GD-020 보호자 사건 공유", () => {
  it("상황 문구, 119 안내, 대응 현황을 보이고 조치 버튼·의심 점수·주소·직전 10초·전화 걸기가 없다", async () => {
    await open();
    expect(screen.getByText(/홍○○ 님 댁에서 .*에 낙상이 의심됩니다\./)).toBeTruthy();
    expect(screen.getByText("응급 시 직접 119에 신고하세요.")).toBeTruthy();
    expect(stepTexts()).toEqual(["담당자에게 알렸습니다", "담당자가 확인합니다", "조치"]);
    expect(screen.queryByText(/가상로|의심 점수|직전 10초|010-/)).toBeNull();
    expect(screen.queryByRole("button", { name: /조치|119|연장/ })).toBeNull();
    expect(document.querySelector('a[href^="tel:"]')).toBeNull();
  });

  it("담당자가 확인·조치하면 새로 고침 없이 대응 현황이 바뀐다", async () => {
    const { harness, incident } = await open();
    act(() => void harness.server.incidents.update(incident.id, { staffRead: true }));
    await screen.findByText("담당자가 확인했습니다");
    act(() => void harness.server.incidents.update(incident.id, { action: { actionType: "ON_SITE", by: "OTHER", actedAt: "2026-12-05T05:35:00Z" } }));
    await screen.findByText("조치: 현장 대응");
  });

  it("무응답이면 직접 확인 안내와 119 접수 결과를 보인다", async () => {
    await open({ status: "ESCALATED_119", emergencyCall: { isAccepted: false, trigger: "NO_RESPONSE" } });
    expect(stepTexts()).toEqual([
      "담당자에게 알렸습니다",
      "담당자가 응답하지 않습니다. 직접 확인하거나 119에 신고해 주세요",
      "119 신고가 접수되지 않았습니다. 직접 119에 전화해 주세요",
    ]);
  });

  it("오탐으로 끝나면 종료 안내가 '이상이 없었습니다'이고 실시간 보기 자리가 없다", async () => {
    const { harness, incident } = await open();
    act(() => harness.server.incidents.close(incident.id, "DISMISSED"));
    act(() => void harness.server.incidents.update(incident.id, { action: { actionType: "FALSE_ALARM", by: "OTHER", actedAt: "2026-12-05T05:34:00Z" } }));
    await screen.findByRole("heading", { name: "확인 결과 이상이 없었습니다" });
    await waitFor(() => expect(screen.queryByRole("heading", { name: "실시간 보기" })).toBeNull());
  });
});
