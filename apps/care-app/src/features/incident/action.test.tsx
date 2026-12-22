// 이슈 #132 완료 조건을 화면에서 확인합니다: 조치 버튼 → 확인 창(ST-021) → 저장. 서버(#108)는 mock이고, 시계는 가짜 Date입니다.
// 폭 360px에서 버튼이 스크롤 없이 보이는지와 확인 창의 모양은 jsdom이 레이아웃을 계산하지 못해 브라우저에서 확인했습니다(PR 본문).
import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_ACCOUNTS } from "../../mocks/fixtures.js";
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

async function logIn(loginId: string) {
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
}

async function openApp(loginId = "TEST-S01", harness = createHarness()) {
  renderApp("/", harness);
  await logIn(loginId);
  await screen.findByRole("heading", { name: "홈" });
  await waitFor(() => expect(harness.server.realtimeSubscribers()).toBeGreaterThan(0));
  return harness;
}

const go = (path: string) => act(() => router.navigate!(path));
const respond = () => screen.findByRole("heading", { name: "사건 대응" });

async function openIncident(init: MockIncidentInit) {
  const harness = await openApp();
  const incident = harness.server.incidents.create({ silent: true, ...init });
  act(() => void router.navigate!(`/incidents/${incident.id}`));
  await respond();
  return { harness, server: harness.server, incident };
}

/** 끝난 사건을 열면 사건 기록(ST-031)이 열립니다. */
async function openRecord(init: MockIncidentInit) {
  const harness = await openApp();
  const incident = harness.server.incidents.create({ silent: true, ...init });
  act(() => void router.navigate!(`/incidents/${incident.id}`));
  await screen.findByRole("heading", { name: "사건 기록" });
  return { harness, server: harness.server, incident };
}

const actionGroup = () => screen.getByRole("group", { name: "조치" });
const actionButton = (name: string) => within(actionGroup()).getByRole("button", { name }) as HTMLButtonElement;
const dialog = () => screen.findByRole("dialog", { name: "조치 확인" });
const confirmButton = (d: HTMLElement) => within(d).getByRole("button", { name: /^(확인|재시도)$/ }) as HTMLButtonElement;
const method = (d: HTMLElement, name: string) => within(d).getByRole("radio", { name }) as HTMLInputElement;
const press = (name: string) => fireEvent.click(actionButton(name));

describe("확인 창(ST-021): 버튼을 누르면 창이 뜨고, 확인 전에는 저장하지 않는다", () => {
  it("대상자 이름과 고른 조치를 크게 다시 보여 주고, 확인·취소 버튼과 메모(선택)가 있다", async () => {
    const { server } = await openIncident(INCIDENT_SCENARIOS.active);
    press("119 신고");
    const d = await dialog();
    expect(within(d).getByText("홍○○ 님")).toBeTruthy();
    expect(within(d).getByText("119에 신고합니다(모의)")).toBeTruthy();
    expect(within(d).getByLabelText("메모(선택)")).toBeTruthy();
    expect(within(d).getByRole("button", { name: "취소" })).toBeTruthy();
    expect(confirmButton(d)).toBeTruthy();
    // 버튼을 눌렀을 뿐이라 서버에는 아무것도 가지 않았다.
    expect(server.actionAttempts).toHaveLength(0);
  });

  it("확인 창은 화면 아래에서 올라오는 시트이고, 직접 대응은 도착 여부를 묻는다고 알린다", async () => {
    await openIncident(INCIDENT_SCENARIOS.active);
    press("직접 대응");
    const d = await dialog();
    expect(d.closest(".cn-sheet")).not.toBeNull();
    expect(within(d).getByText("직접 대응합니다")).toBeTruthy();
    expect(within(d).getByText("현장에 가거나 직접 처리합니다. 30분 뒤 도착 여부를 묻습니다.")).toBeTruthy();
  });

  it("취소하면 창이 닫히고 저장하지 않으며, 조치 버튼은 그대로 눌린다", async () => {
    const { server } = await openIncident(INCIDENT_SCENARIOS.active);
    press("오탐");
    const d = await dialog();
    fireEvent.click(within(d).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "조치 확인" })).toBeNull());
    expect(server.actionAttempts).toHaveLength(0);
    expect(actionButton("오탐").disabled).toBe(false);
  });
});

describe("종료 수단: 오탐·현장 대응은 골라야 확인이 눌리고, 119 신고는 묻지 않는다", () => {
  it("직접 대응: 수단을 고르기 전에는 확인이 막혀 있고, 고르면 눌려 그 수단과 메모가 저장된다", async () => {
    const { server, incident } = await openIncident(INCIDENT_SCENARIOS.active);
    press("직접 대응");
    const d = await dialog();
    expect(within(d).getByRole("radiogroup", { name: "종료 수단" })).toBeTruthy();
    // 버튼 이름에서 빠진 "출동"을 풀어 쓴 문장(명세 05장 ST-021, 부록 B 322번)
    expect(within(d).getByText("직접 대응합니다")).toBeTruthy();
    expect(within(d).getByText("현장에 가거나 직접 처리합니다. 30분 뒤 도착 여부를 묻습니다.")).toBeTruthy();
    expect(within(d).getAllByRole("radio").map((r) => (r as HTMLInputElement).labels?.[0]?.textContent)).toEqual(["화면만 보고", "전화", "방문"]);
    expect(confirmButton(d).disabled).toBe(true);
    fireEvent.click(confirmButton(d));
    expect(server.actionAttempts).toHaveLength(0);

    fireEvent.click(method(d, "방문"));
    fireEvent.change(within(d).getByLabelText("메모(선택)"), { target: { value: "전화 통화 후 방문 중" } });
    expect(confirmButton(d).disabled).toBe(false);
    fireEvent.click(confirmButton(d));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    expect(server.actions[0]).toMatchObject({ incidentId: incident.id, actionType: "ON_SITE", closeMethod: "VISIT", memo: "전화 통화 후 방문 중" });
  });

  it("오탐도 수단을 골라야 확인이 눌린다", async () => {
    const { server } = await openIncident(INCIDENT_SCENARIOS.active);
    press("오탐");
    const d = await dialog();
    expect(confirmButton(d).disabled).toBe(true);
    fireEvent.click(method(d, "화면만 보고"));
    expect(confirmButton(d).disabled).toBe(false);
    fireEvent.click(confirmButton(d));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    expect(server.actions[0]).toMatchObject({ actionType: "FALSE_ALARM", closeMethod: "SCREEN_ONLY" });
  });

  it("119 신고는 종료 수단을 묻지 않고, 고르지 않아도 확인이 눌려 저장된다(수단은 서버가 119 신고로 정함)", async () => {
    const { server } = await openIncident(INCIDENT_SCENARIOS.active);
    press("119 신고");
    const d = await dialog();
    expect(within(d).queryByRole("radiogroup")).toBeNull();
    expect(confirmButton(d).disabled).toBe(false);
    fireEvent.click(confirmButton(d));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    expect(server.actionAttempts[0]!.closeMethod).toBeNull(); // 앱은 수단을 보내지 않는다
    expect(server.actions[0]).toMatchObject({ actionType: "CALL_119", closeMethod: "CALL_119" });
    expect(server.calls119).toHaveLength(1);
  });

  it("메모는 200자까지만 입력된다", async () => {
    await openIncident(INCIDENT_SCENARIOS.active);
    press("119 신고");
    const d = await dialog();
    expect((within(d).getByLabelText("메모(선택)") as HTMLTextAreaElement).maxLength).toBe(200);
  });
});

describe("저장에 성공하면 창이 닫히고 화면이 바뀐다", () => {
  it("현장 대응: 창이 닫히고 대응 중 상태(조치 문구, 119 신고만 켜짐)가 된다", async () => {
    await openIncident(INCIDENT_SCENARIOS.active);
    press("직접 대응");
    const d = await dialog();
    fireEvent.click(method(d, "전화"));
    fireEvent.click(confirmButton(d));
    expect(await screen.findByText("김○○님이 14:00에 조치했습니다(현장 대응)")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "조치 확인" })).toBeNull();
    expect(actionButton("직접 대응").disabled).toBe(true);
    expect(actionButton("오탐").disabled).toBe(true);
    expect(actionButton("119 신고").disabled).toBe(false);
    expect(screen.getByText("주소 보기 60분 남음")).toBeTruthy();
  });

  it("오탐: 사건 기록 화면(ST-031)으로 바뀐다", async () => {
    await openIncident(INCIDENT_SCENARIOS.active);
    press("오탐");
    const d = await dialog();
    fireEvent.click(method(d, "전화"));
    fireEvent.click(confirmButton(d));
    expect(await screen.findByRole("heading", { name: "사건 기록" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "조치" })).toBeNull();
  });
});

describe("저장이 실패하면 재시도할 수 있고, 재시도해도 조치는 1건이다", () => {
  it("창 안에 '저장하지 못했습니다'와 재시도가 보이고, 같은 요청 ID로 다시 보내 한 건만 기록된다", async () => {
    const { server } = await openIncident(INCIDENT_SCENARIOS.active);
    server.failNextActions(1);
    press("직접 대응");
    const d = await dialog();
    fireEvent.click(method(d, "방문"));
    fireEvent.click(confirmButton(d));
    expect(await within(d).findByText(/저장하지 못했습니다/)).toBeTruthy();
    expect(server.actions).toHaveLength(0);
    // 체인은 계속되고 조치 버튼은 눌릴 수 있다: 창을 닫지 않았고 화면 뒤의 버튼은 그대로다.
    expect(within(d).getByRole("button", { name: "재시도" })).toBeTruthy();

    fireEvent.click(within(d).getByRole("button", { name: "재시도" }));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    const ids = server.actionAttempts.map((a) => a.clientRequestId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBe(ids[0]);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "조치 확인" })).toBeNull());
  });

  it("서버는 기록했는데 응답을 받지 못한 경우에도, 재시도하면 같은 결과가 돌아오고 조치는 한 건이다", async () => {
    const { server } = await openIncident(INCIDENT_SCENARIOS.active);
    server.failNextActions(1, { recorded: true });
    press("119 신고");
    const d = await dialog();
    fireEvent.click(confirmButton(d));
    expect(await within(d).findByText(/저장하지 못했습니다/)).toBeTruthy();
    expect(server.actions).toHaveLength(1);
    fireEvent.click(within(d).getByRole("button", { name: "재시도" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "조치 확인" })).toBeNull());
    expect(server.actions).toHaveLength(1);
    expect(server.calls119).toHaveLength(1);
    expect(server.actionAttempts.map((a) => a.clientRequestId)).toEqual([server.actionAttempts[0]!.clientRequestId, server.actionAttempts[0]!.clientRequestId]);
  });

  it("두 번 연속 실패해도 같은 요청 ID로 보내고, 세 번째에 성공하면 한 건이다", async () => {
    const { server } = await openIncident(INCIDENT_SCENARIOS.active);
    server.failNextActions(2);
    press("119 신고");
    const d = await dialog();
    fireEvent.click(confirmButton(d));
    await within(d).findByText(/저장하지 못했습니다/);
    fireEvent.click(within(d).getByRole("button", { name: "재시도" }));
    await waitFor(() => expect(server.actionAttempts).toHaveLength(2));
    await within(d).findByRole("button", { name: "재시도" });
    fireEvent.click(within(d).getByRole("button", { name: "재시도" }));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    expect(new Set(server.actionAttempts.map((a) => a.clientRequestId)).size).toBe(1);
    expect(server.actionAttempts).toHaveLength(3);
  });

  it("실패한 창을 닫으면 화면 위쪽에 '저장하지 못했습니다' 띠와 재시도가 남고, 조치 버튼은 계속 눌린다. 재시도는 확인 창을 거쳐 같은 요청 ID로 보낸다", async () => {
    const { server } = await openIncident(INCIDENT_SCENARIOS.active);
    server.failNextActions(1);
    press("119 신고");
    const d = await dialog();
    fireEvent.click(confirmButton(d));
    await within(d).findByText(/저장하지 못했습니다/);
    fireEvent.click(within(d).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "조치 확인" })).toBeNull());

    const band = await screen.findByText("저장하지 못했습니다(119 신고)");
    expect(band).toBeTruthy();
    expect(actionButton("119 신고").disabled).toBe(false);
    expect(actionButton("오탐").disabled).toBe(false);
    expect(server.actions).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "재시도" }));
    const again = await dialog(); // 확인 창 없이 바로 저장하지 않는다
    expect(server.actionAttempts).toHaveLength(1);
    fireEvent.click(confirmButton(again));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    expect(server.actionAttempts[1]!.clientRequestId).toBe(server.actionAttempts[0]!.clientRequestId);
    await waitFor(() => expect(screen.queryByText("저장하지 못했습니다(119 신고)")).toBeNull());
  });

  it("띠가 남아 있는 중에 버튼을 새로 누르면 새 요청 ID를 쓰고 띠는 사라진다", async () => {
    const { server } = await openIncident(INCIDENT_SCENARIOS.active);
    server.failNextActions(1);
    press("119 신고");
    const first = await dialog();
    fireEvent.click(confirmButton(first));
    await within(first).findByText(/저장하지 못했습니다/);
    fireEvent.click(within(first).getByRole("button", { name: "취소" }));
    await screen.findByText("저장하지 못했습니다(119 신고)");

    press("119 신고");
    const second = await dialog();
    expect(screen.queryByText("저장하지 못했습니다(119 신고)")).toBeNull();
    fireEvent.click(confirmButton(second));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    const [a, b] = server.actionAttempts.map((x) => x.clientRequestId);
    expect(b).not.toBe(a);
  });

  it("취소하고 다시 눌러 연 창은 새 요청 ID를 쓴다", async () => {
    const { server } = await openIncident(INCIDENT_SCENARIOS.active);
    press("119 신고");
    const first = await dialog();
    fireEvent.click(within(first).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "조치 확인" })).toBeNull());
    press("119 신고");
    const second = await dialog();
    fireEvent.click(confirmButton(second));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    expect(server.actionAttempts).toHaveLength(1);
  });

  it("저장 중에는 확인·취소가 막히고 '저장 중…'이 보인다", async () => {
    const { server } = await openIncident(INCIDENT_SCENARIOS.active);
    server.holdActions();
    press("119 신고");
    const d = await dialog();
    fireEvent.click(confirmButton(d));
    const saving = await within(d).findByRole("button", { name: "저장 중…" });
    expect((saving as HTMLButtonElement).disabled).toBe(true);
    expect((within(d).getByRole("button", { name: "취소" }) as HTMLButtonElement).disabled).toBe(true);
    act(() => server.releaseActions());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "조치 확인" })).toBeNull());
    expect(server.actions).toHaveLength(1);
  });
});

describe("다른 담당자가 먼저 조치해 409가 오면 화면이 현재 상태로 바뀐다", () => {
  it("서버가 이미 끝난 사건이라고 하면 창을 닫고 서버의 현재 상태(조치 문구, 119 신고만)로 바꾼다. 조치는 기록되지 않는다", async () => {
    const { server, incident } = await openIncident(INCIDENT_SCENARIOS.active);
    press("오탐");
    const d = await dialog();
    fireEvent.click(method(d, "전화"));
    // 확인을 누르기 전에 다른 담당자가 현장 대응으로 끝냈다(이 화면은 아직 모른다: 알림 없이 서버만 바뀜).
    const until = Date.now() + 42 * 60_000;
    server.incidents.update(
      incident.id,
      {
        status: "RESOLVED",
        timer: null,
        dueAt: null,
        action: { actionType: "ON_SITE", by: "OTHER", actedAt: new Date(Date.now() - 20_000).toISOString() },
        contactViewUntilMs: until,
        contactViewBaseUntilMs: until,
      },
      { silent: true },
    );
    expect(actionButton("오탐").disabled).toBe(false);
    fireEvent.click(confirmButton(d));

    expect(await screen.findByText("이○○님이 13:59에 조치했습니다(현장 대응)")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "조치 확인" })).toBeNull();
    expect(screen.getByText(/이미 끝난 사건이라 저장하지 않았습니다/)).toBeTruthy();
    expect(actionButton("오탐").disabled).toBe(true);
    expect(actionButton("직접 대응").disabled).toBe(true);
    expect(actionButton("119 신고").disabled).toBe(false);
    expect(server.actions).toHaveLength(0);
  });

  it("끝난 사건이 사건 기록(ST-031)이 되는 상태이면 그 화면으로 바뀐다", async () => {
    const { server, incident } = await openIncident(INCIDENT_SCENARIOS.active);
    press("직접 대응");
    const d = await dialog();
    fireEvent.click(method(d, "방문"));
    server.incidents.update(
      incident.id,
      { status: "DISMISSED", timer: null, dueAt: null, action: { actionType: "FALSE_ALARM", by: "OTHER", actedAt: new Date(Date.now() - 3 * 3600_000).toISOString() }, reopenUntilMs: null },
      { silent: true },
    );
    fireEvent.click(confirmButton(d));
    expect(await screen.findByRole("heading", { name: "사건 기록" })).toBeTruthy();
    expect(server.actions).toHaveLength(0);
  });
});

describe("권한은 서버가 판단한다(화면이 버튼을 숨기는 것으로 대신하지 않는다)", () => {
  it("화면은 조치할 수 있다고 믿는데 서버가 403이면, 저장하지 않고 서버의 판단(조회만)으로 바뀐다", async () => {
    const { server, incident } = await openIncident(INCIDENT_SCENARIOS.active);
    press("119 신고");
    const d = await dialog();
    server.incidents.update(incident.id, { canAct: false }, { silent: true }); // 배정이 바뀜
    fireEvent.click(confirmButton(d));
    expect(await screen.findByText("1·2차 담당자가 아니어서 조치할 수 없습니다")).toBeTruthy();
    expect(screen.getByText(/조치할 수 있는 담당자가 아니어서 저장하지 않았습니다/)).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "조치 확인" })).toBeNull();
    expect(server.actions).toHaveLength(0);
  });

  it("조치할 수 없는 사람(canAct 거짓)에게는 조치 버튼 자체가 없다", async () => {
    await openIncident(INCIDENT_SCENARIOS.viewOnly);
    expect(screen.queryByRole("group", { name: "조치" })).toBeNull();
  });
});

describe("상태별 버튼과 확인 창", () => {
  it("회복 확인 대기(RECOVERY_PENDING): '확인하고 끝내기'와 '119 신고'만 보인다", async () => {
    await openIncident(INCIDENT_SCENARIOS.recovery);
    const labels = within(actionGroup())
      .getAllByRole("button")
      .map((b) => b.textContent);
    expect(labels).toEqual(["확인하고 끝내기", "119 신고"]);
  });

  it("'확인하고 끝내기'도 확인 창을 거친다: 대상자 이름, 종료 수단과 메모. 방문이면 현장 대응으로 저장한다", async () => {
    const { server } = await openIncident(INCIDENT_SCENARIOS.recovery);
    press("확인하고 끝내기");
    const d = await dialog();
    expect(within(d).getByText("홍○○ 님")).toBeTruthy();
    expect(confirmButton(d).disabled).toBe(true);
    fireEvent.click(method(d, "방문"));
    fireEvent.click(confirmButton(d));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    expect(server.actions[0]).toMatchObject({ actionType: "ON_SITE", closeMethod: "VISIT" });
  });

  it("'확인하고 끝내기'에서 전화·화면만 보고를 고르면 오탐으로 저장하고 사건 기록으로 간다", async () => {
    for (const choice of ["전화", "화면만 보고"] as const) {
      const { server } = await openIncident(INCIDENT_SCENARIOS.recovery);
      press("확인하고 끝내기");
      const d = await dialog();
      fireEvent.click(method(d, choice));
      fireEvent.click(confirmButton(d));
      await waitFor(() => expect(server.actions).toHaveLength(1));
      expect(server.actions[0]).toMatchObject({ actionType: "FALSE_ALARM", closeMethod: choice === "전화" ? "PHONE" : "SCREEN_ONLY" });
      expect(await screen.findByRole("heading", { name: "사건 기록" })).toBeTruthy();
      cleanup();
    }
  });

  it("119로 넘어간 도움 요청 사건: '끝내기' → 확인 창에서 수단을 고르면 저장하고, 사건이 끝나 진행 중이 아니게 된다(이슈 1094)", async () => {
    const { server } = await openIncident(INCIDENT_SCENARIOS.help);
    expect(
      within(actionGroup())
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["끝내기"]);
    press("끝내기");
    const d = await dialog();
    expect(within(d).getByText("홍○○ 님")).toBeTruthy();
    expect(confirmButton(d).disabled).toBe(true);
    fireEvent.click(method(d, "전화"));
    fireEvent.click(confirmButton(d));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    expect(server.actions[0]).toMatchObject({ actionType: "FALSE_ALARM", closeMethod: "PHONE" });
    expect(await screen.findByRole("heading", { name: "사건 기록" })).toBeTruthy();
  });

  it("119로 넘어간 사건(ESCALATED_119): 현장 대응과 오탐만 보이고 둘 다 수단을 골라야 한다", async () => {
    const { server } = await openIncident(INCIDENT_SCENARIOS.callAccepted);
    expect(
      within(actionGroup())
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["직접 대응", "오탐"]);
    press("오탐");
    const d = await dialog();
    expect(confirmButton(d).disabled).toBe(true);
    fireEvent.click(method(d, "전화"));
    fireEvent.click(confirmButton(d));
    await waitFor(() => expect(server.actions).toHaveLength(1));
  });
});

describe("다른 담당자가 먼저 조치해 끝난 사건: 119 신고만 남는다", () => {
  it("다른 담당자가 현장 대응으로 끝낸 사건(대응 중)이 열려 있으면 119 신고만 눌리고, 누르면 조치가 119 신고로 바뀐다", async () => {
    const { server } = await openIncident(INCIDENT_SCENARIOS.otherActed);
    expect(actionButton("직접 대응").disabled).toBe(true);
    expect(actionButton("오탐").disabled).toBe(true);
    expect(actionButton("119 신고").disabled).toBe(false);
    fireEvent.click(actionButton("직접 대응")); // 막힌 버튼은 창을 열지 않는다
    expect(screen.queryByRole("dialog", { name: "조치 확인" })).toBeNull();

    press("119 신고");
    const d = await dialog();
    fireEvent.click(confirmButton(d));
    expect(await screen.findByText("김○○님이 14:00에 조치했습니다(119 신고)")).toBeTruthy();
    expect(server.actions).toHaveLength(1);
    expect(server.actions[0]).toMatchObject({ actionType: "CALL_119" });
    expect(server.calls119).toHaveLength(1);
  });

  it("다른 담당자가 오탐으로 끝낸 사건은 사건 기록(ST-031)으로 열리고 119 신고 버튼 하나만 있으며, 누르면 119 신고가 저장되고 대응 화면으로 바뀐다", async () => {
    const { server } = await openRecord(INCIDENT_SCENARIOS.falseAlarmByOther);
    expect(screen.getByText("이○○님이 13:58에 조치했습니다(오탐)")).toBeTruthy();
    expect(within(actionGroup()).getAllByRole("button").map((b) => b.textContent)).toEqual(["119 신고"]);
    expect(actionButton("119 신고").disabled).toBe(false);
    press("119 신고");
    const d = await dialog();
    fireEvent.click(confirmButton(d));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    expect(server.actions[0]).toMatchObject({ actionType: "CALL_119" });
    expect(await respond()).toBeTruthy(); // 119 신고로 바뀐 사건은 대응 중(ST-020)
  });

  it("오탐으로 끝난 뒤 서버가 정한 시간이 지나면 사건 기록의 119 신고 버튼도 눌리지 않고, 까닭이 보인다", async () => {
    await openRecord(INCIDENT_SCENARIOS.falseAlarmEnding); // 서버: 20초 뒤까지만 119 신고를 받음
    expect(actionButton("119 신고").disabled).toBe(false);
    expect(screen.queryByText(/119 신고를 누를 수 없습니다/)).toBeNull();
    vi.setSystemTime(T0 + 25_000);
    await waitFor(() => expect(actionButton("119 신고").disabled).toBe(true), { timeout: 3000 });
    expect(screen.getByText("오탐으로 끝난 뒤 시간이 지나 119 신고를 누를 수 없습니다")).toBeTruthy();
  });

  it("오탐을 누른 본인과, 119 신고를 누를 수 있는 시간이 지난 사건의 사건 기록에는 조치 버튼이 없다", async () => {
    await openRecord({ ...INCIDENT_SCENARIOS.falseAlarmByOther, action: { ...INCIDENT_SCENARIOS.falseAlarmByOther.action, by: "SELF" } });
    expect(screen.queryByRole("group", { name: "조치" })).toBeNull();
    cleanup();
    await openRecord(INCIDENT_SCENARIOS.falseAlarm); // 3시간 전에 오탐으로 끝남
    expect(screen.queryByRole("group", { name: "조치" })).toBeNull();
  });

  it("그 시간이 지난 뒤 서버에 119 신고를 보내면 409다(앱의 시계가 아니라 서버가 판단한다)", async () => {
    const { server, incident } = await openRecord(INCIDENT_SCENARIOS.falseAlarmByOther);
    press("119 신고");
    const d = await dialog();
    vi.setSystemTime(T0 + 11 * 60_000); // 서버 시계도 같은 가짜 Date를 쓴다
    server.incidents.update(incident.id, {}, { silent: true });
    fireEvent.click(confirmButton(d));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "조치 확인" })).toBeNull());
    expect(server.actions).toHaveLength(0);
    expect(await screen.findByRole("heading", { name: "사건 기록" })).toBeTruthy();
  });
});

describe("계정 경계: 로그아웃·계정 전환 뒤에 늦게 도착한 조치 응답이 다음 계정 화면을 바꾸지 않는다", () => {
  it("저장 응답이 오기 전에 로그아웃하고 다른 계정이 같은 사건을 열면, 늦은 응답은 이 계정의 자료와 화면을 건드리지 않는다", async () => {
    const harness = await openApp("TEST-S01");
    const incident = harness.server.incidents.create({ ...INCIDENT_SCENARIOS.active, silent: true });
    await go(`/incidents/${incident.id}`);
    await respond();
    harness.server.holdActions();
    press("직접 대응");
    const d = await dialog();
    fireEvent.click(method(d, "방문"));
    fireEvent.click(confirmButton(d));
    await waitFor(() => expect(harness.server.actionAttempts).toHaveLength(1)); // 응답은 붙들려 있다

    await go("/me");
    fireEvent.click(await screen.findByRole("button", { name: "로그아웃" }));
    const confirm = await screen.findByRole("dialog", { name: "로그아웃" });
    fireEvent.click(within(confirm).getByRole("button", { name: "로그아웃" }));
    await screen.findByRole("button", { name: "로그인" });

    await logIn("TEST-S02");
    await screen.findByRole("heading", { name: "홈" });
    await go(`/incidents/${incident.id}`);
    await respond();

    const firstAccount = MOCK_ACCOUNTS.find((a) => a.loginId === "TEST-S01")!.me.id;
    const written = vi.spyOn(QueryClient.prototype, "setQueryData");
    act(() => harness.server.releaseActions()); // 앞 계정의 늦은 응답이 이제 돌아온다
    await new Promise((r) => setTimeout(r, 50));

    const touchedFirstAccount = written.mock.calls.some(([key]) => Array.isArray(key) && key.includes(firstAccount));
    expect(touchedFirstAccount).toBe(false);
    // 다음 계정의 화면에는 앞 계정의 창·띠·안내가 없다. 사건은 서버가 기록한 대로(다른 담당자의 조치) 보인다.
    expect(screen.queryByRole("dialog", { name: "조치 확인" })).toBeNull();
    expect(screen.queryByText(/저장하지 못했습니다/)).toBeNull();
    expect(screen.queryByText(/이미 끝난 사건이라 저장하지 않았습니다/)).toBeNull();
    expect(await screen.findByText("김○○님이 14:00에 조치했습니다(현장 대응)")).toBeTruthy();
    expect(harness.server.actionAttempts).toHaveLength(1); // 다음 계정이 대신 보내지 않았다
  });
});

describe("누움 확인 형태(ST-020, F-INC-08)", () => {
  it("남은 시간 막대 없이 '거실에서 12분째 누워 계십니다'와 버튼 3개만 보이고 119 신고와 의심 점수는 없다", async () => {
    await openIncident(INCIDENT_SCENARIOS.lyingCheck);
    expect(screen.getByText("거실에서 12분째 누워 계십니다")).toBeTruthy();
    expect(screen.queryByRole("timer")).toBeNull();
    expect(within(actionGroup()).getAllByRole("button").map((b) => b.textContent)).toEqual(["정상(낮잠 등)", "방문 필요", "낙상 체인으로 전환"]);
    expect(screen.queryByText("의심 점수")).toBeNull();
    // 판정 직전 10초의 좌표를 재생합니다.
    expect(screen.getByRole("region", { name: "판정 직전 10초" })).toBeTruthy();
  });

  it("정상(낮잠 등)은 확인 창 없이 화면만 보고(SCREEN_ONLY) 오탐으로 바로 저장된다", async () => {
    const { server, incident } = await openIncident(INCIDENT_SCENARIOS.lyingCheck);
    press("정상(낮잠 등)");
    await waitFor(() => expect(server.actions).toHaveLength(1));
    expect(screen.queryByRole("dialog", { name: "조치 확인" })).toBeNull();
    expect(server.actions[0]).toMatchObject({ incidentId: incident.id, actionType: "FALSE_ALARM", closeMethod: "SCREEN_ONLY" });
  });

  it("방문 필요는 확인 창 없이 방문(VISIT)·현장 대응으로 바로 저장된다", async () => {
    const { server } = await openIncident(INCIDENT_SCENARIOS.lyingCheck);
    press("방문 필요");
    await waitFor(() => expect(server.actions).toHaveLength(1));
    expect(server.actions[0]).toMatchObject({ actionType: "ON_SITE", closeMethod: "VISIT" });
  });

  it("낙상 체인으로 전환은 확인 창을 거치고 종료 수단을 묻지 않으며, 저장하면 낙상 체인 화면(남은 시간·119 신고 버튼)으로 바뀐다", async () => {
    const { server, incident } = await openIncident(INCIDENT_SCENARIOS.lyingCheck);
    press("낙상 체인으로 전환");
    const d = await dialog();
    expect(within(d).queryByRole("radio")).toBeNull();
    expect(confirmButton(d).disabled).toBe(false);
    fireEvent.click(confirmButton(d));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    expect(server.actions[0]).toMatchObject({ incidentId: incident.id, actionType: "ESCALATE_CHAIN", closeMethod: null });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "조치 확인" })).toBeNull());
    // 사건은 끝나지 않았고 조치 결과로 보이지 않으며, 낙상과 같은 조치 버튼(직접 대응·오탐·119 신고)이 나옵니다.
    await waitFor(() => expect(within(actionGroup()).getAllByRole("button").map((b) => b.textContent)).toEqual(["직접 대응", "오탐", "119 신고"]));
    expect(screen.queryByText("거실에서 12분째 누워 계십니다")).toBeNull();
  });
});
