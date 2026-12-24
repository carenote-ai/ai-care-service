// 이슈 #131 완료 조건을 화면에서 확인합니다: 사건 대응(ST-020)·사건 기록(ST-031). 서버(#130)는 mock이고, 실시간은 mock WebSocket, 시계는 가짜 Date입니다.
// 폭 360px에서 조치 버튼 셋이 스크롤 없이 보이는지는 jsdom이 레이아웃을 계산하지 못해 브라우저에서 확인했습니다(PR 본문).
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INCIDENT_SCENARIOS } from "../../mocks/incidentScenarios.js";
import type { MockIncidentInit } from "../../mocks/mockServer.js";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";

const T0 = Date.parse("2026-12-08T05:00:00Z"); // KST 14:00
const MIN = 60;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
});

async function logIn(loginId: string) {
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
}

/** 로그인해 홈이 뜨고 실시간 연결까지 이어진 앱 */
async function openApp(loginId = "TEST-S01", harness = createHarness()) {
  renderApp("/", harness);
  await logIn(loginId);
  await screen.findByRole("heading", { name: loginId === "TEST-W01" ? "대시보드" : "홈" });
  await waitFor(() => expect(harness.server.realtimeSubscribers()).toBeGreaterThan(0));
  return harness;
}

const go = (path: string) => act(() => router.navigate!(path));
const respond = () => screen.findByRole("heading", { name: "사건 대응" });
const record = () => screen.findByRole("heading", { name: "사건 기록" });

/** 사건을 만들고(긴급 창이 뜨지 않게 `silent`) 그 화면을 연다 */
async function openIncident(init: MockIncidentInit, options: { loginId?: string; state?: unknown } = {}) {
  const harness = await openApp(options.loginId);
  const incident = harness.server.incidents.create({ silent: true, ...init });
  act(() => void router.navigate!(`/incidents/${incident.id}`, options.state === undefined ? undefined : { state: options.state }));
  return { harness, server: harness.server, incident };
}

const actionGroup = () => screen.getByRole("group", { name: "조치" });
const buttonsIn = (group: HTMLElement) => within(group).getAllByRole("button") as HTMLButtonElement[];

describe("ST-020 사건 대응: 재확인 중", () => {
  it("남은 시간 막대 대신 재확인 문구를 보이고 조치 버튼 3개는 누를 수 있다", async () => {
    await openIncident({ ...INCIDENT_SCENARIOS.active, status: "NOTIFYING_2ND", timer: "RECHECK", dueInSec: 10 });
    await respond();
    expect(screen.getByText("상태를 다시 확인하고 있습니다")).toBeTruthy();
    expect(screen.getByText("곧 결과에 따라 119 신고 여부가 정해집니다")).toBeTruthy();
    expect(screen.queryByRole("timer")).toBeNull();
    const buttons = buttonsIn(actionGroup());
    expect(buttons).toHaveLength(3);
    expect(buttons.every((button) => !button.disabled)).toBe(true);
  });
});

describe("ST-020 사건 대응: 위쪽 정보", () => {
  it("성명·나이·성별·카메라(좌표가 잡힌 카메라 표시)·감지 시각·주소·전화 걸기·의심 점수와 특징별 측정값 칸이 있다", async () => {
    await openIncident({ ...INCIDENT_SCENARIOS.multiCamera, dueInSec: 54 });
    await respond();
    expect(screen.getByText("낙상 의심")).toBeTruthy();
    expect(screen.getByText("홍○○")).toBeTruthy();
    expect(screen.getByText("84세 여성")).toBeTruthy();
    expect(screen.getAllByText("거실").length).toBeGreaterThan(0); // 대상자 칸과 재생 자리의 카메라 탭
    expect(screen.getByText("침실 (지금 좌표가 잡힘)")).toBeTruthy();
    expect(screen.getByText("14:00 (방금 전)")).toBeTruthy();
    expect(screen.getByText("가상동 가상로 1, 101호")).toBeTruthy();
    expect(screen.getByRole("link", { name: "전화 걸기" }).getAttribute("href")).toBe("tel:010-0000-0000");
    expect(screen.getByText("82 / 100점")).toBeTruthy();
    // 측정값은 펼치지 않고 칸으로 바로 보이고, 근거 한 줄은 두지 않는다(명세 05장 ST-020 요소 4, 부록 B 322번)
    const stats = screen.getByLabelText("특징별 측정값");
    expect(within(stats).getByText("엉덩이 하강 속도").nextElementSibling?.textContent).toBe("1.8 신체 길이/초");
    expect(within(stats).getByText("몸통 각도 변화").nextElementSibling?.textContent).toBe("78°");
    expect(screen.queryByText(/측정값 보기/)).toBeNull();
    expect(screen.queryByText(/엉덩이 하강 속도 1.8 신체 길이\/초 · /)).toBeNull();
    // 남은 시간은 고리 옆 글자이고, 아래에 시간이 지나면 일어날 일 한 줄이 있다
    expect(screen.getByRole("timer", { name: "조치까지 0:54" })).toBeTruthy();
    expect(screen.getByText("지나면 2차 담당자에게 알립니다")).toBeTruthy();
  });

  it("주소를 풀지 못했으면 그 사실을 알리고 전화 걸기는 그대로 보인다", async () => {
    await openIncident(INCIDENT_SCENARIOS.addressError);
    await respond();
    expect(screen.getByText("주소를 불러오지 못했습니다")).toBeTruthy();
    expect(screen.getByRole("link", { name: "전화 걸기" })).toBeTruthy();
    expect(screen.queryByText(/가상로/)).toBeNull();
  });

  it("조치 버튼 셋(직접 대응, 오탐, 119 신고)이 있고 모두 켜져 있다", async () => {
    await openIncident(INCIDENT_SCENARIOS.active);
    await respond();
    const buttons = buttonsIn(actionGroup());
    expect(buttons.map((b) => b.textContent)).toEqual(["직접 대응", "오탐", "119 신고"]);
    expect(buttons.every((b) => !b.disabled)).toBe(true);
  });

  it("보호자가 확인했으면 확인 시각을, 아직이면 미확인을 보이고, 보호자 알림이 꺼져 있으면 칸이 없다", async () => {
    const readAt = new Date(T0 - 60_000).toISOString();
    await openIncident({ ...INCIDENT_SCENARIOS.active, guardian: { isAlertEnabled: true, readAt } });
    await respond();
    expect(screen.getByText("보호자 확인함 13:59")).toBeTruthy();
    cleanup();
    await openIncident({ ...INCIDENT_SCENARIOS.active, guardian: { isAlertEnabled: true } });
    await respond();
    expect(screen.getByText("보호자 미확인")).toBeTruthy();
    cleanup();
    await openIncident({ ...INCIDENT_SCENARIOS.active, guardian: { isAlertEnabled: false } });
    await respond();
    expect(screen.queryByText(/보호자 (확인함|미확인)/)).toBeNull();
  });

  it("건강 정보는 어디에도 없다", async () => {
    await openIncident(INCIDENT_SCENARIOS.active);
    await respond();
    expect(document.body.textContent).not.toMatch(/혈압|혈당|복약|진단|질환|병력/);
  });
});

describe("ST-020 사건 대응: 도움 요청 형태(이슈 1033)", () => {
  it("직접 대응·오탐·119 신고 버튼은 없고 '끝내기' 하나만 있다. 점수 대신 도움 요청 문장과 접수 상태를 보인다(이슈 1094)", async () => {
    await openIncident(INCIDENT_SCENARIOS.help);
    await respond();
    expect(screen.getAllByText("도움 요청").length).toBeGreaterThan(0);
    expect(screen.getByText("도움 요청 버튼을 눌렀습니다. 119에 신고합니다")).toBeTruthy();
    expect(screen.getByText("119 신고됨")).toBeTruthy();
    expect(screen.getByText("119에 자동 신고했습니다(모의)")).toBeTruthy();
    expect(buttonsIn(actionGroup()).map((b) => b.textContent)).toEqual(["끝내기"]);
    for (const name of ["직접 대응", "오탐", "119 신고"]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(screen.queryByRole("heading", { name: "의심 점수" })).toBeNull();
  });

  it("낙상 전후 10초 재생 자리가 없고, 카메라가 없으면 빈 카메라 줄을 두지 않는다", async () => {
    await openIncident(INCIDENT_SCENARIOS.help);
    await respond();
    expect(screen.getByText("홍○○")).toBeTruthy();
    expect(screen.queryByText("낙상 전후 10초")).toBeNull();
    expect(screen.queryByText("재생할 움직임 기록이 없습니다")).toBeNull();
    expect(screen.queryByText("카메라")).toBeNull();
  });
});

describe("ST-020 사건 대응: 상태별 변화", () => {
  it("다른 담당자가 조치했으면 누가 언제 조치했는지 알리고 현장 대응·오탐 버튼은 막히고 119 신고만 켜져 있다", async () => {
    await openIncident(INCIDENT_SCENARIOS.otherActed);
    await respond();
    expect(screen.getByText("이○○님이 13:59에 조치했습니다(현장 대응)")).toBeTruthy();
    const [onSite, falseAlarm, call119] = buttonsIn(actionGroup());
    expect(onSite!.disabled).toBe(true);
    expect(falseAlarm!.disabled).toBe(true);
    expect(call119!.disabled).toBe(false);
  });

  it("다른 담당자가 조치하면 새로 고침 없이 화면이 바뀐다(INCIDENT_UPDATED)", async () => {
    const { server, incident } = await openIncident(INCIDENT_SCENARIOS.active);
    await respond();
    expect(buttonsIn(actionGroup()).every((b) => !b.disabled)).toBe(true);
    act(() => server.incidents.update(incident.id, { status: "RESOLVED", timer: null, dueAt: null, action: { actionType: "ON_SITE", by: "OTHER", actedAt: new Date(T0 - 5_000).toISOString() }, contactViewUntilMs: T0 + 10 * MIN * 1000, contactViewBaseUntilMs: T0 + 10 * MIN * 1000 }));
    expect(await screen.findByText("이○○님이 13:59에 조치했습니다(현장 대응)")).toBeTruthy();
    const [onSite, falseAlarm, call119] = buttonsIn(actionGroup());
    expect([onSite!.disabled, falseAlarm!.disabled, call119!.disabled]).toEqual([true, true, false]);
    expect(screen.queryByRole("timer")).toBeNull();
  });

  it("회복 확인 대기: 움직임 확인 띠와 '확인하고 끝내기'·119 신고", async () => {
    await openIncident(INCIDENT_SCENARIOS.recovery);
    await respond();
    expect(screen.getByText("움직임이 다시 확인되었습니다")).toBeTruthy();
    expect(buttonsIn(actionGroup()).map((b) => b.textContent)).toEqual(["확인하고 끝내기", "119 신고"]);
  });

  it("119 접수가 확인되기 전에는 '자동 신고했습니다(모의)'를 보이지 않고, 직접 전화 안내와 119 전화 버튼을 보인다", async () => {
    await openIncident(INCIDENT_SCENARIOS.callNotAccepted);
    await respond();
    expect(screen.queryByText(/자동 신고했습니다/)).toBeNull();
    expect(screen.getByText("119 신고가 접수되지 않았습니다. 직접 119에 전화해 주세요")).toBeTruthy();
    expect(screen.getByRole("link", { name: "119에 전화하기" }).getAttribute("href")).toBe("tel:119");
  });

  it("119 접수가 확인되면 '119에 자동 신고했습니다(모의)'를 보인다", async () => {
    await openIncident(INCIDENT_SCENARIOS.callAccepted);
    await respond();
    expect(screen.getByText("119에 자동 신고했습니다(모의)")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "119에 전화하기" })).toBeNull();
    expect(buttonsIn(actionGroup()).map((b) => b.textContent)).toEqual(["직접 대응", "오탐"]);
  });

  it("'119에 자동 신고했습니다(모의)' 띠는 빨간 색을 두고 실패(X) 아이콘 대신 안내 아이콘을 쓴다(이슈 1098)", async () => {
    await openIncident(INCIDENT_SCENARIOS.callAccepted);
    await respond();
    const alert = screen.getByText("119에 자동 신고했습니다(모의)").closest(".cn-alert")!;
    expect(alert.classList.contains("danger")).toBe(true);
    expect(alert.querySelector(".ico-error-fill")).toBeNull();
    expect(alert.querySelector(".ico-information-fill")).not.toBeNull();
  });

  it("자동 119 접수 뒤 현장 대응으로 끝나도 '119 신고됨'과 자동 신고 띠가 남고 '119 신고' 버튼이 없다(이슈 374)", async () => {
    await openIncident(INCIDENT_SCENARIOS.callAcceptedThenActed);
    await respond();
    expect(screen.getByText("119 신고됨")).toBeTruthy();
    expect(screen.getByText("119에 자동 신고했습니다(모의)")).toBeTruthy();
    expect(screen.getByText("이○○님이 13:59에 조치했습니다(현장 대응)")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "119 신고" })).toBeNull();
    expect(screen.queryByRole("group", { name: "조치" })).toBeNull();
  });

  it("자동 119 접수가 확인되지 않은 채 현장 대응으로 끝나면 '119 신고'가 켜져 있다(다시 접수할 길, 이슈 374 후속)", async () => {
    await openIncident({ ...INCIDENT_SCENARIOS.callAcceptedThenActed, emergencyCall: { isAccepted: false } });
    await respond();
    expect(screen.queryByText("119에 자동 신고했습니다(모의)")).toBeNull();
    // 목록과 같은 배지, 버튼이 남은 까닭을 알리는 접수 안 됨 띠(부록 B 278번)
    expect(screen.getByText("119 접수 확인 필요")).toBeTruthy();
    expect(screen.queryByText("119 신고됨")).toBeNull();
    expect(screen.getByText("119 신고가 접수되지 않았습니다. 직접 119에 전화해 주세요")).toBeTruthy();
    const call119 = within(actionGroup()).getByRole("button", { name: "119 신고" }) as HTMLButtonElement;
    expect(call119.disabled).toBe(false);
  });

  it("늦게 도착한 기록은 감지 시각과 알림 시각을 함께 보인다", async () => {
    await openIncident(INCIDENT_SCENARIOS.late);
    await respond();
    expect(screen.getByText("늦게 도착한 기록입니다. 감지 13:22 · 알림 14:00")).toBeTruthy();
  });

  it("복구 뒤 이어 간 사건 띠", async () => {
    await openIncident(INCIDENT_SCENARIOS.resumed);
    await respond();
    expect(screen.getByText("시스템 장애로 늦게 알린 사건입니다")).toBeTruthy();
  });

  it("2차 알림이면 2차 배지와 '2차 담당자에게도 알렸습니다'가 보인다", async () => {
    await openIncident(INCIDENT_SCENARIOS.second);
    await respond();
    expect(screen.getByText("2차")).toBeTruthy();
    expect(screen.getByText("2차 담당자에게도 알렸습니다")).toBeTruthy();
    expect(screen.getByText("지나면 119에 신고합니다")).toBeTruthy();
  });

  it("남은 시간은 시간이 흐르면 줄어든다", async () => {
    await openIncident({ ...INCIDENT_SCENARIOS.active, dueInSec: 30 });
    await respond();
    expect(screen.getByRole("timer", { name: "조치까지 0:30" })).toBeTruthy();
    vi.setSystemTime(T0 + 10_000);
    await waitFor(() => expect(screen.getByRole("timer", { name: "조치까지 0:20" })).toBeTruthy(), { timeout: 3000 });
  });
});

describe("ST-020 사건 대응: 조치할 수 없는 사람과 대응 중", () => {
  it("canAct가 거짓이면 조치 버튼 없이 1·2차 담당자 이름을 보인다", async () => {
    await openIncident(INCIDENT_SCENARIOS.viewOnly);
    await respond();
    expect(screen.queryByRole("group", { name: "조치" })).toBeNull();
    expect(screen.getByText("1·2차 담당자가 아니어서 조치할 수 없습니다")).toBeTruthy();
    expect(screen.getByText("1차 담당자 김○○")).toBeTruthy();
    expect(screen.getByText("2차 담당자 이○○")).toBeTruthy();
  });

  it("조치한 본인에게는 대응 중 문구와 남은 열람 시간이 보이고, 끝나기 10분 전이 아니면 연장 버튼이 없다", async () => {
    await openIncident(INCIDENT_SCENARIOS.acting);
    await respond();
    expect(screen.getByText("김○○님이 13:59에 조치했습니다(현장 대응)")).toBeTruthy();
    expect(screen.getByText("주소 보기 42분 남음")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "30분 연장" })).toBeNull();
  });

  it("끝나기 10분 안쪽이면 연장 버튼이 보이고, 누르면 30분이 늘어난다", async () => {
    await openIncident(INCIDENT_SCENARIOS.actingEnding);
    await respond();
    expect(screen.getByText("주소 보기 8분 남음")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "30분 연장" }));
    expect(await screen.findByText("주소 보기 38분 남음")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "30분 연장" })).toBeNull();
  });

  it("다른 담당자가 조치한 사건에는 연장 버튼이 없다(조치한 본인만)", async () => {
    await openIncident({ ...INCIDENT_SCENARIOS.otherActed, contactViewInSec: 8 * MIN });
    await respond();
    expect(screen.getByText("주소 보기 8분 남음")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "30분 연장" })).toBeNull();
  });
});

describe("대응 중 시간이 끝나면 ST-031로 바뀐다", () => {
  it("화면을 연 채 contactViewUntil이 지나면 새로 고침 없이 사건 기록이 되고, 주소와 전화번호가 없다", async () => {
    await openIncident({ ...INCIDENT_SCENARIOS.acting, contactViewInSec: 3 });
    await respond();
    expect(screen.getByText("가상동 가상로 1, 101호")).toBeTruthy();
    expect(screen.getByRole("link", { name: "전화 걸기" })).toBeTruthy();
    vi.setSystemTime(T0 + 4_000);
    await record();
    expect(screen.queryByText(/가상로/)).toBeNull();
    expect(screen.queryByRole("link", { name: "전화 걸기" })).toBeNull();
    expect(screen.queryByRole("group", { name: "조치" })).toBeNull();
    expect(document.body.innerHTML).not.toContain("010-0000-0000");
  });

  it("이미 끝난 대응 중 사건을 열면 처음부터 사건 기록이고 주소가 없다", async () => {
    const { server } = await openApp();
    const incident = server.incidents.create({ ...INCIDENT_SCENARIOS.acting, contactViewInSec: 3, silent: true });
    vi.setSystemTime(T0 + 10_000);
    await go(`/incidents/${incident.id}`);
    await record();
    expect(screen.queryByText(/가상로/)).toBeNull();
    expect(document.body.innerHTML).not.toContain("010-0000-0000");
  });
});

describe("ST-031 사건 기록", () => {
  it("끝난 사건: 결과·대상자·카메라·감지 시각·조치 내용·종료 수단이 있고 조치 버튼과 주소가 없다", async () => {
    await openIncident(INCIDENT_SCENARIOS.record);
    await record();
    expect(screen.getByText("현장 대응")).toBeTruthy();
    expect(screen.getByText("홍○○")).toBeTruthy();
    expect(screen.getByText("84세 여성")).toBeTruthy();
    expect(screen.getByText("거실")).toBeTruthy();
    expect(screen.getByText("김○○님이 11:00에 조치했습니다(현장 대응)")).toBeTruthy();
    expect(screen.getByText("종료 수단: 방문")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "조치" })).toBeNull();
    expect(screen.queryByText(/가상로/)).toBeNull();
    expect(screen.queryByRole("link", { name: "전화 걸기" })).toBeNull();
  });

  it("오탐으로 끝난 사건의 결과는 오탐이다", async () => {
    await openIncident(INCIDENT_SCENARIOS.falseAlarm);
    await record();
    expect(screen.getAllByText("오탐").length).toBeGreaterThan(0);
    expect(screen.getByText("종료 수단: 전화")).toBeTruthy();
  });

  it("결과 분류: 기록된 값이 골라져 있고, 칩을 고르면 저장되어 서버 값으로 바뀐다", async () => {
    const { server, incident } = await openIncident({ ...INCIDENT_SCENARIOS.record, outcome: "REAL_FALL" });
    await record();
    const result = screen.getByRole("radiogroup", { name: "결과" });
    const radio = (name: string) => within(result).getByRole("radio", { name }) as HTMLInputElement;
    expect(radio("실제 낙상").checked).toBe(true);
    await waitFor(() => expect(radio("기타").disabled).toBe(false));
    fireEvent.click(radio("기타"));
    await waitFor(() => expect(radio("기타").checked).toBe(true));
    await waitFor(() => expect(radio("기타").disabled).toBe(false));
    expect(server.requests.filter((r) => r.method === "PUT" && r.path === `/incidents/${incident.id}/outcome`)).toHaveLength(1);
    expect(server.incidents.get(incident.id)?.outcome).toBe("OTHER");
  });

  it("결과 분류: 오탐을 고르면 사유 칩이 나오고, 사유를 고르면 함께 저장된다", async () => {
    const { server, incident } = await openIncident(INCIDENT_SCENARIOS.record);
    await record();
    const result = screen.getByRole("radiogroup", { name: "결과" });
    await waitFor(() => expect((within(result).getByRole("radio", { name: "오탐" }) as HTMLInputElement).disabled).toBe(false));
    expect(screen.queryByRole("radiogroup", { name: "오탐 사유" })).toBeNull();
    fireEvent.click(within(result).getByRole("radio", { name: "오탐" }));
    const reasons = await screen.findByRole("radiogroup", { name: "오탐 사유" });
    expect(within(reasons).getAllByRole("radio").map((r) => r.getAttribute("value"))).toEqual(["SIT_OR_LIE", "PICK_UP", "CAMERA_BLOCKED", "OTHER"]);
    expect(within(reasons).getByRole("radio", { name: "앉기·눕기 동작" })).toBeTruthy();
    await waitFor(() => expect((within(reasons).getByRole("radio", { name: "물건 줍기" }) as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(within(reasons).getByRole("radio", { name: "물건 줍기" }));
    await waitFor(() => expect(server.incidents.get(incident.id)).toMatchObject({ outcome: "FALSE_ALARM", falseAlarmReason: "PICK_UP" }));
    await waitFor(() => expect((within(reasons).getByRole("radio", { name: "물건 줍기" }) as HTMLInputElement).checked).toBe(true));
  });

  it("결과 분류: 저장 중에는 칩이 막히고, 실패하면 고른 값이 저장 전 값으로 돌아가고 서버 문구가 보인다", async () => {
    const { server, incident } = await openIncident({ ...INCIDENT_SCENARIOS.record, outcome: "REAL_FALL" });
    await record();
    const result = screen.getByRole("radiogroup", { name: "결과" });
    const radio = (name: string) => within(result).getByRole("radio", { name }) as HTMLInputElement;
    await waitFor(() => expect(radio("기타").disabled).toBe(false));
    server.incidents.holdOutcome();
    server.incidents.rejectOutcome("INCIDENT_NOT_CLOSED");
    fireEvent.click(radio("기타"));
    await waitFor(() => expect(radio("기타").checked).toBe(true));
    for (const r of within(result).getAllByRole("radio")) expect((r as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText("저장하는 중입니다")).toBeTruthy();
    act(() => server.incidents.releaseOutcome());
    expect(await screen.findByText("아직 끝나지 않은 사건입니다. 사건이 끝난 뒤 결과를 분류해 주세요.")).toBeTruthy();
    expect(radio("실제 낙상").checked).toBe(true);
    expect(radio("기타").checked).toBe(false);
    expect(radio("기타").disabled).toBe(false);
    expect(server.incidents.get(incident.id)?.outcome).toBe("REAL_FALL");
  });

  it("결과 분류: 1·2차가 아닌 생활지원사는 칩을 읽기만 하고 서버로 보내지 않는다", async () => {
    const { server } = await openIncident({ ...INCIDENT_SCENARIOS.record, outcome: "REAL_FALL", canAct: false });
    await record();
    await waitFor(() => expect(server.requests.some((r) => r.method === "GET" && r.path.endsWith("/assignments"))).toBe(true));
    const result = screen.getByRole("radiogroup", { name: "결과" });
    for (const r of within(result).getAllByRole("radio")) expect((r as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(within(result).getByRole("radio", { name: "기타" }));
    expect(server.requests.filter((r) => r.method === "PUT").map((r) => r.path)).toEqual([]);
  });

  it("결과 분류: 사회복지사는 배정 목록을 보지 않고 저장한다", async () => {
    const { server, incident } = await openIncident({ ...INCIDENT_SCENARIOS.record, canAct: false }, { loginId: "TEST-W01" });
    await record();
    const result = screen.getByRole("radiogroup", { name: "결과" });
    fireEvent.click(within(result).getByRole("radio", { name: "실제 낙상" }));
    await waitFor(() => expect(server.incidents.get(incident.id)?.outcome).toBe("REAL_FALL"));
    expect(server.requests.some((r) => r.path.endsWith("/assignments"))).toBe(false);
  });

  it("결과 분류: 조치가 오탐이면 결과는 오탐으로 잠기고 사유만 고른다", async () => {
    const { server, incident } = await openIncident({ ...INCIDENT_SCENARIOS.falseAlarm, outcome: "FALSE_ALARM" });
    await record();
    const result = screen.getByRole("radiogroup", { name: "결과" });
    for (const r of within(result).getAllByRole("radio")) expect((r as HTMLInputElement).disabled).toBe(true);
    const reasons = screen.getByRole("radiogroup", { name: "오탐 사유" });
    await waitFor(() => expect((within(reasons).getByRole("radio", { name: "카메라 가림" }) as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(within(reasons).getByRole("radio", { name: "카메라 가림" }));
    await waitFor(() => expect(server.incidents.get(incident.id)).toMatchObject({ outcome: "FALSE_ALARM", falseAlarmReason: "CAMERA_BLOCKED" }));
  });

  it("결과가 비어 있으면 아직 기록되지 않았다고 알린다", async () => {
    await openIncident(INCIDENT_SCENARIOS.record);
    await record();
    expect(screen.getByText("아직 결과가 기록되지 않았습니다.")).toBeTruthy();
  });

  it("조치가 오탐인 사건은 결과가 오탐으로 보인다", async () => {
    await openIncident(INCIDENT_SCENARIOS.falseAlarm);
    await record();
    const result = screen.getByRole("radiogroup", { name: "결과" });
    expect((within(result).getByRole("radio", { name: "오탐" }) as HTMLInputElement).checked).toBe(true);
  });

  it("오탐 뒤 119 신고를 누를 수 있으면 마지막 시각을 한 줄로 알린다", async () => {
    await openIncident(INCIDENT_SCENARIOS.falseAlarmByOther);
    await record();
    expect(screen.getByText(/^\d\d:\d\d까지 119 신고를 누를 수 있습니다$/)).toBeTruthy();
  });

  it("조치할 수 없는 사람이 끝난 사건을 열어도 사건 기록이다", async () => {
    await openIncident({ ...INCIDENT_SCENARIOS.record, canAct: false });
    await record();
  });

  // 요소 7 "사건 보고서 보기"(명세 부록 B 231번, #1001)
  const REPORT_ID = "60000000-0000-4000-8000-000000001001";
  const reportButton = () => screen.queryByRole("button", { name: "사건 보고서 보기" });
  const where = () => `${router.location?.pathname}${router.location?.search}`;

  it("사건 보고서가 없으면 사건 보고서 보기가 없다", async () => {
    await openIncident(INCIDENT_SCENARIOS.record);
    await record();
    expect(reportButton()).toBeNull();
  });

  it("사회복지사의 검토 대기 보고서는 SW-031로 연다", async () => {
    await openIncident({ ...INCIDENT_SCENARIOS.record, report: { id: REPORT_ID, status: "PENDING_REVIEW" } }, { loginId: "TEST-W01" });
    await record();
    fireEvent.click(reportButton()!);
    await waitFor(() => expect(where()).toBe(`/sw/reports/${REPORT_ID}`));
  });

  it("사회복지사라도 검토 대기가 아니면 ST-060으로 연다", async () => {
    await openIncident({ ...INCIDENT_SCENARIOS.record, report: { id: REPORT_ID, status: "APPROVED" } }, { loginId: "TEST-W01" });
    await record();
    fireEvent.click(reportButton()!);
    await waitFor(() => expect(where()).toBe(`/reports/${REPORT_ID}?section=1`));
  });

  it("생활지원사는 검토 대기 보고서도 ST-060으로 연다", async () => {
    await openIncident({ ...INCIDENT_SCENARIOS.record, report: { id: REPORT_ID, status: "PENDING_REVIEW" } });
    await record();
    fireEvent.click(reportButton()!);
    await waitFor(() => expect(where()).toBe(`/reports/${REPORT_ID}?section=1`));
  });
});

describe("다른 사건 n건", () => {
  it("진행 중인 사건이 둘이면 '다른 사건 1건'이 보이고, 누르면 긴급 창(ST-010)으로 간다", async () => {
    const harness = await openApp();
    act(() => {
      harness.server.incidents.create({ recipientName: "첫째" });
      harness.server.incidents.create({ recipientName: "둘째" });
    });
    const dialog = await screen.findByRole("alertdialog", { name: "긴급 알림" });
    fireEvent.click(within(within(dialog).getAllByRole("article")[0]!).getByRole("button", { name: "확인하기" }));
    await respond();
    fireEvent.click(await screen.findByRole("button", { name: "다른 사건 1건" }));
    const again = await screen.findByRole("alertdialog", { name: "긴급 알림" });
    expect(within(again).getAllByRole("article")).toHaveLength(2);
  });

  it("사건이 하나뿐이면 '다른 사건' 띠가 없다", async () => {
    const harness = await openApp();
    act(() => void harness.server.incidents.create({}));
    const dialog = await screen.findByRole("alertdialog", { name: "긴급 알림" });
    fireEvent.click(within(dialog).getByRole("button", { name: "확인하기" }));
    await respond();
    expect(screen.queryByRole("button", { name: /다른 사건/ })).toBeNull();
  });
});

describe("열람(READ) 보고", () => {
  it("푸시로 들어온 사건 화면에 들어오면 로그인 토큰으로 READ를 한 번 보낸다", async () => {
    const harness = await openApp();
    let notificationId = "";
    act(() => void (notificationId = harness.server.incidents.create({ push: true }).notificationId!));
    const dialog = await screen.findByRole("alertdialog", { name: "긴급 알림" });
    fireEvent.click(within(dialog).getByRole("button", { name: "확인하기" }));
    await respond();
    await waitFor(() => expect(harness.server.notificationEvents).toEqual([{ notificationId, status: "READ" }]));
    await new Promise((r) => setTimeout(r, 50));
    expect(harness.server.notificationEvents).toHaveLength(1);
    expect(harness.server.requests.filter((r) => r.path.endsWith("/events"))).toHaveLength(1);
  });

  it("서버가 오류(500)를 내면 다시 보낸다", async () => {
    const harness = await openApp();
    harness.server.failNextNotificationEvents(2);
    let notificationId = "";
    act(() => void (notificationId = harness.server.incidents.create({ push: true }).notificationId!));
    const dialog = await screen.findByRole("alertdialog", { name: "긴급 알림" });
    fireEvent.click(within(dialog).getByRole("button", { name: "확인하기" }));
    await respond();
    await waitFor(() => expect(harness.server.notificationEvents).toEqual([{ notificationId, status: "READ" }]));
    expect(harness.server.requests.filter((r) => r.path.endsWith("/events"))).toHaveLength(3);
  });

  it("푸시 없이(라우터 상태 없이) 열어도 사건 상세의 myNotification.id로 READ를 한 번 보낸다", async () => {
    const { server, incident } = await openIncident({ ...INCIDENT_SCENARIOS.active, myNotification: true });
    await respond();
    const notificationId = incident.myNotificationId!;
    await waitFor(() => expect(server.notificationEvents).toEqual([{ notificationId, status: "READ" }]));
    await new Promise((r) => setTimeout(r, 50));
    expect(server.requests.filter((r) => r.path.endsWith("/events"))).toHaveLength(1);
  });

  it("화면이 떠 있는 동안 myNotification.id가 새 ID로 바뀌면 새 ID로 한 번 더 보내고, 같은 ID로 다시 받으면 더 보내지 않는다 (이슈 318)", async () => {
    const { server, incident } = await openIncident({ ...INCIDENT_SCENARIOS.active, myNotification: true });
    await respond();
    const firstId = incident.myNotificationId!;
    await waitFor(() => expect(server.notificationEvents).toEqual([{ notificationId: firstId, status: "READ" }]));
    // 같은 ID로 상세를 다시 받아도 더 보내지 않는다.
    act(() => server.incidents.update(incident.id, {}));
    await new Promise((r) => setTimeout(r, 50));
    expect(server.notificationEvents).toHaveLength(1);
    // 2차로 넘어가 2차 알림 ID가 오면 그 ID로 보낸다.
    const secondId = "31000000-0000-4000-8000-0000000000bb";
    act(() => server.incidents.update(incident.id, { status: "NOTIFYING_2ND", myNotificationId: secondId }));
    await waitFor(() => expect(server.notificationEvents).toEqual([{ notificationId: firstId, status: "READ" }, { notificationId: secondId, status: "READ" }]));
    await new Promise((r) => setTimeout(r, 50));
    expect(server.notificationEvents).toHaveLength(2);
  });

  it("끝난 사건을 알림 ID와 함께 열어 사건 기록(ST-031)이 되어도 READ를 한 번 보낸다 (이슈 1128)", async () => {
    const notificationId = "30000000-0000-4000-8000-0000000000cc";
    const { server } = await openIncident(INCIDENT_SCENARIOS.record, { state: { notificationId } });
    await record();
    await waitFor(() => expect(server.notificationEvents).toEqual([{ notificationId, status: "READ" }]));
    await new Promise((r) => setTimeout(r, 50));
    expect(server.requests.filter((r) => r.path.endsWith("/events"))).toHaveLength(1);
  });

  it("사건 기록에 myNotification이 없고 라우터 상태에도 알림 ID가 없으면 READ를 보내지 않는다 (이슈 1128)", async () => {
    const { server } = await openIncident({ ...INCIDENT_SCENARIOS.record, myNotification: false });
    await record();
    await new Promise((r) => setTimeout(r, 50));
    expect(server.requests.filter((r) => r.path.endsWith("/events"))).toHaveLength(0);
  });

  it("라우터 상태의 알림 ID와 myNotification.id가 둘 다 있으면 라우터 상태 값만 보낸다", async () => {
    const stateId = "30000000-0000-4000-8000-0000000000aa";
    const { server, incident } = await openIncident({ ...INCIDENT_SCENARIOS.active, myNotification: true }, { state: { notificationId: stateId } });
    await respond();
    expect(incident.myNotificationId).not.toBe(stateId);
    await waitFor(() => expect(server.notificationEvents).toEqual([{ notificationId: stateId, status: "READ" }]));
    await new Promise((r) => setTimeout(r, 50));
    expect(server.notificationEvents).toHaveLength(1);
  });

  it("긴급 창을 띄운 것만으로는 보내지 않고, 창의 확인하기로 사건 화면에 들어오면 푸시 없이도 보낸다", async () => {
    const harness = await openApp();
    let notificationId = "";
    act(() => void (notificationId = harness.server.incidents.create({ myNotification: true }).myNotificationId!));
    const dialog = await screen.findByRole("alertdialog", { name: "긴급 알림" });
    await new Promise((r) => setTimeout(r, 50));
    expect(harness.server.notificationEvents).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "확인하기" }));
    await respond();
    await waitFor(() => expect(harness.server.notificationEvents).toEqual([{ notificationId, status: "READ" }]));
    await new Promise((r) => setTimeout(r, 50));
    expect(harness.server.notificationEvents).toHaveLength(1);
  });

  it("알림 ID를 모르는 채(주소로 바로 들어옴) 열면 보내지 않는다", async () => {
    // 이 담당자에게 간 체인 알림이 없어 사건 상세의 myNotification도 null이다(mock 기본은 알림을 받은 1차 담당자, #405).
    const { server } = await openIncident({ ...INCIDENT_SCENARIOS.active, myNotification: false });
    await respond();
    await new Promise((r) => setTimeout(r, 50));
    expect(server.notificationEvents).toEqual([]);
    expect(server.requests.some((r) => r.path.endsWith("/events"))).toBe(false);
  });
});

describe("이미 받은 상세와 계정 경계", () => {
  it("다시 받는 동안에도 이미 받은 상세는 지워지지 않고, 응답이 오면 바뀐다", async () => {
    const { server, incident } = await openIncident({ ...INCIDENT_SCENARIOS.active, score: 70 });
    await respond();
    expect(screen.getByText("70 / 100점")).toBeTruthy();
    server.incidents.holdDetail();
    act(() => server.incidents.update(incident.id, { score: 90 }));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByText("70 / 100점")).toBeTruthy();
    expect(screen.getByText("홍○○")).toBeTruthy();
    expect(buttonsIn(actionGroup())).toHaveLength(3);
    act(() => server.incidents.releaseDetail());
    expect(await screen.findByText("90 / 100점")).toBeTruthy();
  });

  it("다시 받기에 실패해도 마지막으로 받은 내용을 그대로 보이고 알린다", async () => {
    const { server, incident } = await openIncident(INCIDENT_SCENARIOS.active);
    await respond();
    server.incidents.failDetail(true);
    act(() => server.incidents.update(incident.id, { score: 90 }));
    expect(await screen.findByText("최신 상태를 불러오지 못했습니다. 마지막으로 받은 내용을 보여 줍니다.")).toBeTruthy();
    expect(screen.getByText("홍○○")).toBeTruthy();
    expect(buttonsIn(actionGroup())).toHaveLength(3);
  });

  it("로그아웃·계정 전환 뒤 늦게 온 응답이 다음 계정 화면에 앞 계정의 내용을 섞지 않는다", async () => {
    const harness = await openApp("TEST-S01");
    const incident = harness.server.incidents.create({ ...INCIDENT_SCENARIOS.otherActed, silent: true });
    harness.server.incidents.holdDetail(); // 앞 계정의 요청(김○○ 기준: 조치자는 "이○○")이 붙들린다
    await go(`/incidents/${incident.id}`);
    await new Promise((r) => setTimeout(r, 30));
    await go("/me");
    fireEvent.click(await screen.findByRole("button", { name: "로그아웃" }));
    const confirm = await screen.findByRole("dialog", { name: "로그아웃" });
    fireEvent.click(within(confirm).getByRole("button", { name: "로그아웃" }));
    await screen.findByRole("button", { name: "로그인" });

    await logIn("TEST-S02");
    await screen.findByRole("heading", { name: "홈" });
    await go(`/incidents/${incident.id}`);
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText(/조치했습니다/)).toBeNull();
    act(() => harness.server.incidents.releaseDetail()); // 앞 계정의 늦은 응답과 이 계정의 응답이 함께 돌아온다
    // 이 계정(이○○) 기준으로는 조치자가 "김○○"이다. 앞 계정 기준의 "이○○님이"는 어디에도 없어야 한다.
    expect(await screen.findByText("김○○님이 13:59에 조치했습니다(현장 대응)")).toBeTruthy();
    expect(screen.queryByText(/이○○님이/)).toBeNull();
  });
});

describe("ST-020 대응 중: 결과 분류 (이슈 160)", () => {
  it("대응 중에는 ST-031과 같은 결과 분류 칩으로 저장하고, 진행 중인 사건에는 칩이 없다", async () => {
    const { server, incident } = await openIncident(INCIDENT_SCENARIOS.acting);
    await respond();
    const result = screen.getByRole("radiogroup", { name: "결과" });
    await waitFor(() => expect((within(result).getByRole("radio", { name: "실제 낙상" }) as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(within(result).getByRole("radio", { name: "실제 낙상" }));
    await waitFor(() => expect(server.incidents.get(incident.id)?.outcome).toBe("REAL_FALL"));
    await waitFor(() => expect((within(result).getByRole("radio", { name: "실제 낙상" }) as HTMLInputElement).checked).toBe(true));
    cleanup();

    await openIncident({ ...INCIDENT_SCENARIOS.multiCamera, dueInSec: 54 });
    await respond();
    expect(screen.queryByRole("radiogroup", { name: "결과" })).toBeNull();
  });
});

describe("낙상 전후 10초 스켈레톤 재생 (ST-020·ST-031, 명세 03 F-INC-02 3번)", () => {
  const clipArea = () => screen.getByRole("region", { name: "낙상 전후 10초" });

  it("사건 대응 화면은 감지한 카메라를 바로 재생하고 카메라를 바꿀 수 있다", async () => {
    const { server, incident } = await openIncident(INCIDENT_SCENARIOS.multiCamera);
    await respond();
    expect(await screen.findByRole("img", { name: "거실 관절 움직임" })).toBeTruthy();
    expect(within(clipArea()).getByRole("button", { name: "일시정지" })).toBeTruthy();
    fireEvent.click(within(clipArea()).getByRole("tab", { name: "침실" }));
    expect(screen.getByRole("img", { name: "침실 관절 움직임" })).toBeTruthy();
    expect(server.requests.some((r) => r.path === `/incidents/${incident.id}/clips`)).toBe(true);
  });

  it("사건 기록 화면에도 재생이 있다", async () => {
    await openIncident(INCIDENT_SCENARIOS.record);
    await record();
    expect(await screen.findByRole("img", { name: "거실 관절 움직임" })).toBeTruthy();
  });

  it("보존 기간이 지났으면 그 사실을 알린다", async () => {
    await openIncident({ ...INCIDENT_SCENARIOS.record, isClipExpired: true });
    await record();
    expect(await screen.findByText("보존 기간이 지났습니다")).toBeTruthy();
    expect(screen.queryByRole("img", { name: /관절 움직임/ })).toBeNull();
  });

  it("좌표가 없는 사건은 기록이 없다고 알린다", async () => {
    // 도움 요청의 사건 대응(ST-020)에는 재생 자리가 없어(이슈 1033) 사건 기록에서 본다
    await openIncident({ ...INCIDENT_SCENARIOS.record, type: "HELP_REQUEST" });
    await record();
    expect(await screen.findByText("재생할 움직임 기록이 없습니다")).toBeTruthy();
  });
});
