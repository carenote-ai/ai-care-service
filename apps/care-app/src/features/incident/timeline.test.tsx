// 이슈 #178 완료 조건(ST-020·ST-031 타임라인, 메모의 출처 `입력`)을 화면에서 확인합니다 (mock 서버 연결).
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { TimelineEntry } from "@ai-care/contracts";
import { collapseTimeline, timelineLine } from "./IncidentTimeline.js";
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
  it("ST-020은 접힌 타임라인에 자동 기록을 `자동` 칩으로 보이고, 메모를 저장하면 `입력` 칩 줄이 더해진다", async () => {
    await openIncident(INCIDENT_SCENARIOS.acting);
    await screen.findByRole("heading", { name: "사건 대응" });
    const list = await screen.findByRole("list", { name: "사건 타임라인", hidden: true });
    expect(within(list).getAllByText("자동", { exact: true }).length).toBeGreaterThan(0);
    expect(within(list).queryByText("입력")).toBeNull();
    fireEvent.change(screen.getByLabelText("메모 추가"), { target: { value: "14:35 전화, 미수신" } });
    fireEvent.click(screen.getByRole("button", { name: "메모 저장" }));
    expect(await screen.findByText("메모 · 14:35 전화, 미수신")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "사건 타임라인", hidden: true })).getByText("입력")).toBeTruthy();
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

describe("연속 재확인 합치기", () => {
  const at = (minute: number) => `2026-12-21T01:${String(minute).padStart(2, "0")}:00.000Z`;
  const recheck = (minute: number, result: string | null, step = 1): TimelineEntry => ({
    at: at(minute),
    kind: "RECHECK",
    source: "AUTO",
    detail: { step, ...(result ? { result } : {}) },
  });
  const other = (minute: number, kind: TimelineEntry["kind"]): TimelineEntry => ({ at: at(minute), kind, source: "AUTO", detail: {} });

  it("바로 이어진 같은 단계·같은 결과의 재확인은 한 줄로 합치고 처음~마지막 시각을 보존한다", () => {
    const rows = collapseTimeline([recheck(0, "UNKNOWN"), recheck(1, "UNKNOWN"), recheck(2, "UNKNOWN")]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ count: 3, lastAt: at(2) });
    expect(timelineLine(rows[0]!.entry)).toBe("재확인 · 1차 · 판정 불가");
  });

  it("결과나 단계가 다르거나 다른 종류 줄이 사이에 있으면 합치지 않는다", () => {
    expect(collapseTimeline([recheck(0, "UNKNOWN"), recheck(1, "DANGER_PERSISTS")])).toHaveLength(2);
    expect(collapseTimeline([recheck(0, "UNKNOWN", 1), recheck(1, "UNKNOWN", 2)])).toHaveLength(2);
    expect(collapseTimeline([recheck(0, "UNKNOWN"), other(1, "STEP_CHANGED"), recheck(2, "UNKNOWN")])).toHaveLength(3);
  });

  it("재확인이 아닌 줄은 같은 종류가 이어져도 합치지 않는다", () => {
    expect(collapseTimeline([other(0, "PUSH_SENT"), other(1, "PUSH_SENT")])).toHaveLength(2);
  });

  it("같은 분에 같은 알림을 여러 사람에게 보낸 줄은 한 줄로 합치고 받는 사람을 모은다", () => {
    const push = (second: number, type: string, receiverRole: string): TimelineEntry => ({
      at: `2026-12-21T00:37:${String(second).padStart(2, "0")}.000Z`,
      kind: "PUSH_SENT",
      source: "AUTO",
      detail: { type, step: null, receiverRole },
    });
    const rows = collapseTimeline([
      push(41, "INCIDENT_STEP", "CARE_WORKER"),
      push(46, "INCIDENT_ESCALATED_119", "SOCIAL_WORKER"),
      push(46, "INCIDENT_ESCALATED_119", "CARE_WORKER"),
    ]);
    expect(rows.map((r) => r.receivers)).toEqual([["생활지원사"], ["사회복지사", "생활지원사"]]);
  });
});
