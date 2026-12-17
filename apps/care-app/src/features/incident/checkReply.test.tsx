// 이슈 #136(닫은 뒤 확인·도착 확인 응답 화면) 완료 조건을 화면에서 확인합니다.
// 서버(#135)는 mock이고, 시계는 가짜 Date입니다. 답을 받을 수 있는지(10분, 기다리는 질문, 받은 사람)의 서버 쪽 판단은 backend 시험이 실제 DB로 확인합니다(#135).
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INCIDENT_SCENARIOS } from "../../mocks/incidentScenarios.js";
import type { MockIncidentInit } from "../../mocks/mockServer.js";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";
import { OUTCOME_ANCHOR_ID } from "./useCheckReply.js";

const T0 = Date.parse("2026-12-08T05:00:00Z"); // KST 14:00
const NOTIF = "30000000-0000-4000-8000-0000000000aa";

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

/** 로그인한 뒤 알림을 눌러 들어온 것처럼(라우터 상태에 알림 ID와 종류) 사건 화면을 엽니다. */
async function openFromNotification(init: MockIncidentInit, notificationType: string | null, heading: string) {
  const harness = createHarness();
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-S01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "홈" });
  const incident = harness.server.incidents.create({ silent: true, ...init });
  act(() => void router.navigate!(`/incidents/${incident.id}`, { state: { notificationId: NOTIF, ...(notificationType ? { notificationType } : {}) } }));
  await screen.findByRole("heading", { name: heading });
  return { server: harness.server, incident };
}

/** 다른 담당자가 2분 전에 "화면만 보고" 오탐으로 닫았고, 로그인한 담당자가 닫은 뒤 확인 알림을 받은 사건 */
const closeChecked: MockIncidentInit = {
  ...INCIDENT_SCENARIOS.falseAlarmByOther,
  close: { closeMethod: "SCREEN_ONLY" },
  closeCheckRequested: true,
};
/** 로그인한 담당자가 30분 전에 "현장 출동"으로 끝냈고 "도착하셨나요?"를 기다리는 사건(대응 중) */
const dispatchAsked: MockIncidentInit = {
  type: "FALL",
  status: "RESOLVED",
  timer: "DISPATCH_CHECK",
  dueInSec: 5 * 60,
  action: { actionType: "ON_SITE", by: "SELF", actedAgoSec: 30 * 60 },
  close: { closeMethod: "VISIT" },
  contactViewInSec: 30 * 60,
  dispatchCheckPending: true,
};

const band = () => screen.queryByText("오탐으로 닫힌 뒤에도 일어나지 않았습니다");
/** 띠의 "119 신고"를 누르고 `ST-021`과 같은 확인 창에서 확인합니다. */
async function confirmCall119() {
  fireEvent.click(within(band()!.closest("[role=alert]") as HTMLElement).getByRole("button", { name: "119 신고" }));
  fireEvent.click(within(await screen.findByRole("dialog", { name: "조치 확인" })).getByRole("button", { name: "확인" }));
}
const button = (name: string) => screen.queryByRole("button", { name });

describe("닫은 뒤 확인 (완료 조건 1·3·4)", () => {
  it("알림을 눌러 들어오면 위쪽 띠에 '119 신고'와 '오탐 맞음'이 보이고, 아래쪽 '119 신고'는 겹쳐 두지 않는다", async () => {
    await openFromNotification(closeChecked, "INCIDENT_CLOSE_CHECK", "사건 기록");
    expect(band()).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "119 신고" })).toHaveLength(1);
    expect(button("오탐 맞음")).toBeTruthy();
  });

  it("알림 없이 연 사건 기록에는 띠가 없다(기존 '119 신고'만)", async () => {
    await openFromNotification(closeChecked, null, "사건 기록");
    expect(band()).toBeNull();
    expect(button("오탐 맞음")).toBeNull();
  });

  it("'119 신고'는 ST-021과 같은 확인 창을 거치고, 취소하면 보내지 않는다", async () => {
    const { server } = await openFromNotification(closeChecked, "INCIDENT_CLOSE_CHECK", "사건 기록");
    fireEvent.click(within(band()!.closest("[role=alert]") as HTMLElement).getByRole("button", { name: "119 신고" }));
    const dialog = await screen.findByRole("dialog", { name: "조치 확인" });
    expect(within(dialog).getByText("119에 신고합니다(모의)")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "조치 확인" })).toBeNull());
    expect(server.calls119).toEqual([]);
    expect(server.requests.some((r) => r.path.endsWith("/close-check-replies"))).toBe(false);
  });

  it("'119 신고'를 확인하면 모의 119 접수가 1건 생기고 띠가 사라진다", async () => {
    const { server, incident } = await openFromNotification(closeChecked, "INCIDENT_CLOSE_CHECK", "사건 기록");
    await confirmCall119();
    await screen.findByText("119 신고를 보냈습니다.");
    expect(server.calls119).toEqual([incident.id]);
    expect(server.checkReplies).toEqual([{ incidentId: incident.id, kind: "CLOSE_CHECK", reply: "CALL_119" }]);
    expect(band()).toBeNull();
  });

  it("'오탐 맞음'을 누르면 확인 창이 뜨고, 취소하면 아무것도 보내지 않는다", async () => {
    const { server } = await openFromNotification(closeChecked, "INCIDENT_CLOSE_CHECK", "사건 기록");
    fireEvent.click(button("오탐 맞음")!);
    const dialog = await screen.findByRole("dialog", { name: "오탐 맞음" });
    expect(within(dialog).getByText("오탐으로 확정합니다. 119에 신고하지 않습니다")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "오탐 맞음" })).toBeNull());
    expect(server.checkReplies).toEqual([]);
    expect(server.requests.some((r) => r.path.endsWith("/close-check-replies"))).toBe(false);
    expect(band()).toBeTruthy();
  });

  it("확인 창에서 확인하면 '오탐 맞음'을 저장하고 119는 나가지 않는다", async () => {
    const { server, incident } = await openFromNotification(closeChecked, "INCIDENT_CLOSE_CHECK", "사건 기록");
    fireEvent.click(button("오탐 맞음")!);
    fireEvent.click(within(await screen.findByRole("dialog", { name: "오탐 맞음" })).getByRole("button", { name: "오탐 맞음" }));
    await screen.findByText("오탐으로 확정했습니다. 119에 신고하지 않습니다.");
    expect(server.checkReplies).toEqual([{ incidentId: incident.id, kind: "CLOSE_CHECK", reply: "CONFIRM_FALSE" }]);
    expect(server.calls119).toEqual([]);
  });

  it("답할 시간(서버의 call119Until)이 지나면 버튼이 막히고 안내가 보인다", async () => {
    await openFromNotification({ ...closeChecked, reopenInSec: 20 }, "INCIDENT_CLOSE_CHECK", "사건 기록");
    expect((button("오탐 맞음") as HTMLButtonElement).disabled).toBe(false);
    vi.setSystemTime(T0 + 25_000);
    await screen.findByText("답할 수 있는 시간이 지났습니다.", undefined, { timeout: 3000 });
    const top = band()!.closest("[role=alert]") as HTMLElement;
    expect((within(top).getByRole("button", { name: "119 신고" }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(top).getByRole("button", { name: "오탐 맞음" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("10분이 지난 사건을 열면 처음부터 버튼이 막혀 있다", async () => {
    await openFromNotification({ ...closeChecked, action: { actionType: "FALSE_ALARM", by: "OTHER", actedAgoSec: 11 * 60 } }, "INCIDENT_CLOSE_CHECK", "사건 기록");
    expect(screen.getByText("답할 수 있는 시간이 지났습니다.")).toBeTruthy();
    expect((button("오탐 맞음") as HTMLButtonElement).disabled).toBe(true);
  });

  it("저장하지 못하면 재시도 버튼이 보이고, 재시도는 같은 요청 ID로 보내 119가 한 번만 접수된다", async () => {
    const { server, incident } = await openFromNotification(closeChecked, "INCIDENT_CLOSE_CHECK", "사건 기록");
    server.failNextCheckReplies(1);
    await confirmCall119();
    await screen.findByText("저장하지 못했습니다.");
    expect(server.calls119).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "재시도" }));
    await screen.findByText("119 신고를 보냈습니다.");
    expect(server.calls119).toEqual([incident.id]);
  });

  it("확인 창을 연 채 다른 사건으로 옮겨 가면 창과 띠를 앞 사건에 두고 가지 않는다", async () => {
    const { server } = await openFromNotification(closeChecked, "INCIDENT_CLOSE_CHECK", "사건 기록");
    fireEvent.click(button("오탐 맞음")!);
    await screen.findByRole("dialog", { name: "오탐 맞음" });
    const other = server.incidents.create({ silent: true, ...dispatchAsked });
    act(() => void router.navigate!(`/incidents/${other.id}`, { state: { notificationId: NOTIF, notificationType: "DISPATCH_CHECK" } }));
    await screen.findByRole("heading", { name: "사건 대응" });
    expect(screen.queryByRole("dialog", { name: "오탐 맞음" })).toBeNull();
    expect(screen.getByText("도착하셨나요?")).toBeTruthy();
    expect(server.checkReplies).toEqual([]);
  });

  it("확인 요청을 받지 않은 담당자에게는 서버가 거절하고 까닭을 보인다", async () => {
    const { server } = await openFromNotification({ ...closeChecked, closeCheckRequested: false }, "INCIDENT_CLOSE_CHECK", "사건 기록");
    await confirmCall119();
    await screen.findByText("이 확인 요청을 받은 담당자가 아니어서 보내지 않았습니다.");
    expect(server.calls119).toEqual([]);
    expect(band()).toBeNull();
  });
});

describe("도착 확인 (완료 조건 2)", () => {
  it("알림을 눌러 들어오면 '도착하셨나요?'와 세 버튼이 보인다", async () => {
    await openFromNotification(dispatchAsked, "DISPATCH_CHECK", "사건 대응");
    expect(screen.getByText("도착하셨나요?")).toBeTruthy();
    for (const name of ["도착함", "가는 중", "못 감"]) expect(button(name)).toBeTruthy();
  });

  it("'도착함'을 누르면 답을 저장하고 결과 입력(결과 분류)으로 옮겨 간다", async () => {
    const { server, incident } = await openFromNotification(dispatchAsked, "DISPATCH_CHECK", "사건 대응");
    fireEvent.click(button("도착함")!);
    await screen.findByText("도착을 알렸습니다. 결과를 입력해 주세요.");
    expect(server.checkReplies).toEqual([{ incidentId: incident.id, kind: "DISPATCH_CHECK", reply: "ARRIVED" }]);
    await waitFor(() => expect(document.activeElement?.id).toBe(OUTCOME_ANCHOR_ID));
    expect(button("도착함")).toBeNull();
  });

  it("'가는 중'이면 다시 물을 시각을, '못 감'이면 1·2차에게 알린다는 것을 보인다", async () => {
    await openFromNotification(dispatchAsked, "DISPATCH_CHECK", "사건 대응");
    fireEvent.click(button("가는 중")!);
    await screen.findByText("가는 중으로 알렸습니다. 14:30에 다시 묻습니다.");
    cleanup();
    await openFromNotification(dispatchAsked, "DISPATCH_CHECK", "사건 대응");
    fireEvent.click(button("못 감")!);
    await screen.findByText("못 감으로 알렸습니다. 1·2차 담당자에게 알립니다.");
  });

  it("기다리는 질문이 없으면(이미 답함) 서버의 409를 안내하고 버튼을 거둔다", async () => {
    await openFromNotification({ ...dispatchAsked, dispatchCheckPending: false }, "DISPATCH_CHECK", "사건 대응");
    fireEvent.click(button("가는 중")!);
    await screen.findByText("지금은 답할 수 있는 확인 요청이 없습니다. 이미 답했거나 답할 시간이 지났습니다.");
    expect(button("도착함")).toBeNull();
  });

  it("저장하지 못하면 재시도 버튼이 보인다", async () => {
    const { server, incident } = await openFromNotification(dispatchAsked, "DISPATCH_CHECK", "사건 대응");
    server.failNextCheckReplies(1);
    fireEvent.click(button("가는 중")!);
    await screen.findByText("저장하지 못했습니다.");
    fireEvent.click(screen.getByRole("button", { name: "재시도" }));
    await screen.findByText("가는 중으로 알렸습니다. 14:30에 다시 묻습니다.");
    expect(server.checkReplies).toEqual([{ incidentId: incident.id, kind: "DISPATCH_CHECK", reply: "ON_THE_WAY" }]);
  });

  it("알림 없이 연 사건 대응에는 도착 확인 버튼이 없다", async () => {
    await openFromNotification(dispatchAsked, null, "사건 대응");
    expect(screen.queryByText("도착하셨나요?")).toBeNull();
  });
});
