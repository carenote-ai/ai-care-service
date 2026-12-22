// 이슈 1122: 배정이 빠진 대상은 404로 옵니다(#898). care-app이 그 404를 "저장하지 못했습니다" 재시도나 다시 시도 화면이 아니라 거절로 다루는지 봅니다.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { INCIDENT_SCENARIOS } from "../../mocks/incidentScenarios.js";
import type { MockIncidentInit } from "../../mocks/mockServer.js";
import { createHarness, renderApp, router, type Harness } from "../../testing/renderApp.js";
import { ROUTES } from "../../routes.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

async function login(loginId: string, harness: Harness = createHarness()) {
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await waitFor(() => expect(screen.queryByLabelText("로그인 ID")).toBeNull());
  return harness;
}

async function openIncident(init: MockIncidentInit, state?: Record<string, unknown>, harness?: Harness) {
  const { server } = await login("TEST-S01", harness);
  const incident = server.incidents.create({ silent: true, ...init });
  act(() => void router.navigate!(`/incidents/${incident.id}`, state ? { state } : undefined));
  return { server, incident };
}

/** 화면이 모르는 채로 배정을 뺍니다. */
const unassign = (server: Harness["server"], id: string, silent = true) => server.incidents.update(id, { isAssigned: false }, { silent });

const expectRefused = async () => {
  expect(await screen.findByText("사건을 찾을 수 없습니다")).toBeTruthy();
  expect(screen.queryByText(/저장하지 못했습니다/)).toBeNull();
  expect(screen.queryByRole("button", { name: /다시 시도/ })).toBeNull();
};

describe("배정이 빠진 뒤 보내기 (404)", () => {
  it("조치: 거절 안내를 한 번 보이고 재시도를 남기지 않는다", async () => {
    const { server, incident } = await openIncident(INCIDENT_SCENARIOS.active);
    fireEvent.click(await screen.findByRole("button", { name: /119 신고/ }));
    const dialog = await screen.findByRole("dialog", { name: "조치 확인" });
    unassign(server, incident.id);
    fireEvent.click(within(dialog).getByRole("button", { name: "확인" }));
    await expectRefused();
    expect(screen.getAllByText(/조치할 수 있는 담당자가 아니어서 저장하지 않았습니다/)).toHaveLength(1);
    expect(server.actions).toHaveLength(0);
  });

  it("상태 확인됨", async () => {
    const { server, incident } = await openIncident({ ...INCIDENT_SCENARIOS.active, timer: "UNOBSERVED", dueInSec: 40 });
    fireEvent.click(await screen.findByRole("button", { name: "상태 확인됨" }));
    const dialog = await screen.findByRole("dialog", { name: "상태 확인됨" });
    unassign(server, incident.id);
    fireEvent.click(within(dialog).getByRole("button", { name: "상태 확인됨" }));
    await expectRefused();
    expect(screen.getByText(/담당자가/)).toBeTruthy();
  });

  it("다시 열기", async () => {
    const source = INCIDENT_SCENARIOS.falseAlarmByOther;
    const { server, incident } = await openIncident({ ...source, action: { ...source.action, by: "SELF" }, reopenInSec: 300 });
    fireEvent.click(await screen.findByRole("button", { name: "오탐 취소" }));
    const dialog = await screen.findByRole("dialog", { name: "오탐 취소" });
    unassign(server, incident.id);
    fireEvent.click(within(dialog).getByRole("button", { name: "다시 열기" }));
    await expectRefused();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("닫은 뒤 확인 답", async () => {
    const { server, incident } = await openIncident(
      { ...INCIDENT_SCENARIOS.falseAlarmByOther, close: { closeMethod: "SCREEN_ONLY" }, closeCheckRequested: true },
      { notificationId: "0192f000-0000-7000-8000-000000000001", notificationType: "INCIDENT_CLOSE_CHECK" },
    );
    const band = (await screen.findByText("오탐으로 닫힌 뒤에도 일어나지 않았습니다")).closest("[role=alert]") as HTMLElement;
    unassign(server, incident.id);
    fireEvent.click(within(band).getByRole("button", { name: "119 신고" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "조치 확인" })).getByRole("button", { name: "확인" }));
    await expectRefused();
  });
});

describe("받아 둔 사건 상세", () => {
  it("다시 받기가 404면 주소·전화번호를 더 보이지 않는다", async () => {
    const { server, incident } = await openIncident(INCIDENT_SCENARIOS.active);
    await screen.findByRole("button", { name: /119 신고/ });
    expect(document.body.textContent).toContain("가상로 1");
    expect(document.querySelector('a[href^="tel:"]')).not.toBeNull();
    act(() => unassign(server, incident.id, false));
    await expectRefused();
    expect(document.body.textContent).not.toContain("가상로 1");
    expect(document.querySelector('a[href^="tel:"]')).toBeNull();
  });
});

describe("404 뒤의 실패", () => {
  it("다시 받기가 5xx여도 주소·전화번호를 되살리지 않는다", async () => {
    const harness = createHarness();
    let isDown = false;
    let failures = 0;
    const flaky = createHarness({
      server: harness.server,
      cookieJar: harness.cookieJar,
      fetch: (input, init) => {
        const url = new URL(String(input instanceof Request ? input.url : input), "http://app");
        if (isDown && /\/incidents\/[^/]+$/.test(url.pathname)) {
          failures += 1;
          return Promise.resolve(new Response("", { status: 500 }));
        }
        return harness.server.fetch(input, init);
      },
    });
    const { server, incident } = await openIncident(INCIDENT_SCENARIOS.active, undefined, flaky);
    await screen.findByRole("button", { name: /119 신고/ });
    act(() => unassign(server, incident.id, false));
    await expectRefused();
    isDown = true;
    act(() => server.incidents.update(incident.id, {}));
    await waitFor(() => expect(failures).toBeGreaterThan(0));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByText("사건을 찾을 수 없습니다")).toBeTruthy();
    expect(document.body.textContent).not.toContain("가상로 1");
    expect(document.querySelector('a[href^="tel:"]')).toBeNull();
  });
});

describe("늦게 온 옛 응답", () => {
  it("404보다 늦게 온 옛 200이 주소·전화번호를 되살리지 않는다", async () => {
    const harness = createHarness();
    let holdPath: string | null = null;
    const releases: Array<() => void> = [];
    const slow = createHarness({
      server: harness.server,
      cookieJar: harness.cookieJar,
      fetch: async (input, init) => {
        const url = new URL(String(input instanceof Request ? input.url : input), "http://app");
        // 긴급 창도 같은 경로를 읽으므로, 배정이 있을 때 나간 요청을 모두 붙들어 둡니다.
        if (holdPath !== null && url.pathname.endsWith(holdPath)) {
          const old = await harness.server.fetch(input, init); // 배정이 있을 때의 200
          await new Promise<void>((resolve) => releases.push(resolve));
          return old;
        }
        return harness.server.fetch(input, init);
      },
    });
    const { server, incident } = await openIncident(INCIDENT_SCENARIOS.active, undefined, slow);
    await screen.findByRole("button", { name: /119 신고/ });
    holdPath = `/incidents/${incident.id}`;
    act(() => server.incidents.update(incident.id, {}));
    await waitFor(() => expect(releases.length).toBeGreaterThanOrEqual(2));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    holdPath = null;
    act(() => unassign(server, incident.id, false));
    await expectRefused();
    await act(async () => {
      releases.forEach((release) => release());
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.getByText("사건을 찾을 수 없습니다")).toBeTruthy();
    expect(document.body.textContent).not.toContain("가상로 1");
  });
});

describe("대상 하나를 읽는 화면의 404", () => {
  const id = "0192f000-0000-7000-8000-00000000abcd";
  it.each([
    ["ST-040 대상자", "TEST-S01", ROUTES.recipient(id), /\/recipients\/[^/]+$/],
    ["ST-050 안부확인 기록", "TEST-S01", ROUTES.visitLog(id), /\/visit-logs\/[^/]+$/],
    ["CW-020 안부확인 수정", "TEST-S01", ROUTES.editVisitLog(id), /\/visit-logs\/(?!schema)[^/]+$/],
    ["CW-031 추출 결과", "TEST-S01", ROUTES.extraction(id), /\/documents\/[^/]+$/],
    ["SW-030 보고서 검토", "TEST-W01", ROUTES.socialWorkerReport(id), /\/reports\/[^/]+$/],
    ["SW-033 전달 현황", "TEST-W01", ROUTES.reportDeliveries(id), /\/reports\/[^/]+/],
    ["SW-051 대상자 수정", "TEST-W01", ROUTES.editManagedRecipient(id), /\/recipients\/[^/]+/],
    ["SW-052 담당자 배정", "TEST-W01", ROUTES.staffAssignment(id), /\/(assignments|assignable)/],
    ["ST-071 보완 상세", "TEST-S01", ROUTES.supplement(id), /\/reports\/[^/]+$/],
    ["GD-031 보고서 보기", "TEST-G01", ROUTES.guardianReportView(id), /\/reports\/[^/]+$/],
  ])("%s", async (_name, loginId, path, pattern) => {
    const harness = createHarness();
    let isGone = false;
    let hits = 0;
    const gone = createHarness({
      server: harness.server,
      cookieJar: harness.cookieJar,
      fetch: (input, init) => {
        const url = new URL(String(input instanceof Request ? input.url : input), "http://app");
        if (isGone && (init?.method ?? "GET") === "GET" && pattern.test(url.pathname)) {
          hits += 1;
          return Promise.resolve(new Response(JSON.stringify({ error: { code: "RESOURCE_NOT_FOUND", message: "찾을 수 없습니다." } }), { status: 404, headers: { "Content-Type": "application/json" } }));
        }
        return harness.server.fetch(input, init);
      },
    });
    await login(loginId, gone);
    isGone = true;
    act(() => void router.navigate!(path));
    expect((await screen.findAllByText(/볼 수 없|배정된 대상자만/)).length).toBeGreaterThan(0);
    expect(hits).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /다시 시도/ })).toBeNull();
  });
});
