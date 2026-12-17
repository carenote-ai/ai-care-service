// 이슈 #179(F-INC-09 오탐으로 끝낸 사건 다시 열기) 완료 조건을 화면에서 확인합니다: "오탐 취소" → 확인 창 → 새 사건.
// 서버(#179)는 mock이고, 시계는 가짜 Date입니다. 서버 쪽 판단(10분, 진행 중 사건, 이미 다시 엶)은 backend 시험이 실제 DB로 확인합니다.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INCIDENT_SCENARIOS } from "../../mocks/incidentScenarios.js";
import type { MockIncidentInit } from "../../mocks/mockServer.js";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";

const T0 = Date.parse("2026-12-08T05:00:00Z"); // KST 14:00

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function openRecord(init: MockIncidentInit) {
  const harness = createHarness();
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-S01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "홈" });
  const incident = harness.server.incidents.create({ silent: true, ...init });
  act(() => void router.navigate!(`/incidents/${incident.id}`));
  await screen.findByRole("heading", { name: "사건 기록" });
  return { server: harness.server, incident };
}

const reopenButton = () => screen.queryByRole("button", { name: "오탐 취소" });
const dialog = () => screen.findByRole("dialog", { name: "오탐 취소" });
/** 오탐을 누른 본인이 2분 전에 오탐으로 끝낸 사건 */
const myFalseAlarm: MockIncidentInit = { ...INCIDENT_SCENARIOS.falseAlarmByOther, action: { ...INCIDENT_SCENARIOS.falseAlarmByOther.action, by: "SELF" } };

describe("오탐 취소 버튼 (완료 조건 2)", () => {
  it("오탐으로 끝난 지 10분 안이면 오탐을 누른 본인과 다른 1·2차 모두에게 보인다", async () => {
    await openRecord(myFalseAlarm);
    expect(reopenButton()).toBeTruthy();
    cleanup();
    await openRecord(INCIDENT_SCENARIOS.falseAlarmByOther);
    expect(reopenButton()).toBeTruthy();
  });

  it("서버가 정한 시각이 지나면 버튼이 사라지고, 오래전 오탐·현장 대응·1·2차가 아닌 담당자에게는 처음부터 없다", async () => {
    await openRecord(INCIDENT_SCENARIOS.falseAlarmEnding); // 서버: 20초 뒤까지
    expect(reopenButton()).toBeTruthy();
    vi.setSystemTime(T0 + 25_000);
    await waitFor(() => expect(reopenButton()).toBeNull(), { timeout: 3000 });
    cleanup();
    await openRecord(INCIDENT_SCENARIOS.falseAlarm); // 3시간 전
    expect(reopenButton()).toBeNull();
    cleanup();
    await openRecord({ ...myFalseAlarm, canAct: false });
    expect(reopenButton()).toBeNull();
    cleanup();
    await openRecord({ ...INCIDENT_SCENARIOS.falseAlarmByOther, action: { actionType: "ON_SITE", by: "OTHER", actedAgoSec: 2 * 3600 }, status: "RESOLVED", close: { closeMethod: "VISIT" } });
    expect(reopenButton()).toBeNull();
  });
});

describe("확인 창과 새 사건 (완료 조건 1·3)", () => {
  it("누르면 명세 문구의 확인 창이 뜨고, 취소하면 아무것도 보내지 않는다", async () => {
    const { server, incident } = await openRecord(myFalseAlarm);
    fireEvent.click(reopenButton()!);
    const d = await dialog();
    expect(within(d).getByText("새 사건으로 다시 엽니다. 알림 체인이 1차부터 다시 시작됩니다")).toBeTruthy();
    fireEvent.click(within(d).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "오탐 취소" })).toBeNull());
    expect(server.incidents.get(incident.id)?.close?.linkedIncidentId).toBeNull();
  });

  it("확인하면 새 사건(사건 대응)으로 옮겨 가고, 새 사건에서 원래 사건으로, 원래 사건에서 새 사건으로 갈 수 있다", async () => {
    const { server, incident } = await openRecord(myFalseAlarm);
    fireEvent.click(reopenButton()!);
    fireEvent.click(within(await dialog()).getByRole("button", { name: "다시 열기" }));
    expect(await screen.findByRole("heading", { name: "사건 대응" })).toBeTruthy();
    const original = server.incidents.get(incident.id)!;
    const newId = original.close?.linkedIncidentId;
    expect(newId).toBeTruthy();
    expect(server.incidents.get(newId!)).toMatchObject({ status: "NOTIFYING_1ST", reopenedFromId: incident.id });
    // 원래 사건은 끝난 상태 그대로, 결과 분류만 기타
    expect(original).toMatchObject({ status: "DISMISSED", outcome: "OTHER" });

    expect(screen.getByText("오탐 취소로 다시 연 사건입니다.")).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "원래 사건 보기" }));
    expect(await screen.findByRole("heading", { name: "사건 기록" })).toBeTruthy();
    // 다시 연 원래 사건에는 오탐 취소가 없고, 새 사건으로 가는 연결이 있다.
    await waitFor(() => expect(screen.getByRole("link", { name: "이어진 새 사건 보기" })).toBeTruthy());
    expect(reopenButton()).toBeNull();
  });

  it("서버가 409이면 창을 닫고 까닭을 보이며 새 사건으로 가지 않는다", async () => {
    const { server, incident } = await openRecord(myFalseAlarm);
    server.incidents.rejectReopen("INCIDENT_REOPEN_NOT_ALLOWED");
    fireEvent.click(reopenButton()!);
    fireEvent.click(within(await dialog()).getByRole("button", { name: "다시 열기" }));
    expect(await screen.findByText(/오탐 취소를 할 수 없습니다/)).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "오탐 취소" })).toBeNull();
    expect(screen.getByRole("heading", { name: "사건 기록" })).toBeTruthy();
    expect(server.incidents.get(incident.id)?.close?.linkedIncidentId).toBeNull();
  });

  it("연결이 끊기면 창 안에 실패 문구가 남고, 다시 누르면 새 사건 하나로 옮겨 간다", async () => {
    const { server, incident } = await openRecord(myFalseAlarm);
    server.incidents.rejectReopen("INTERNAL_ERROR");
    fireEvent.click(reopenButton()!);
    const d = await dialog();
    fireEvent.click(within(d).getByRole("button", { name: "다시 열기" }));
    expect(await within(d).findByText("다시 열지 못했습니다. 다시 시도해 주세요.")).toBeTruthy();
    fireEvent.click(within(d).getByRole("button", { name: "다시 열기" }));
    expect(await screen.findByRole("heading", { name: "사건 대응" })).toBeTruthy();
    expect(server.incidents.get(incident.id)?.close?.linkedIncidentId).toBeTruthy();
  });
});
