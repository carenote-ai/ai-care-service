// 이슈 #125 완료 조건을 화면에서 확인합니다: 앱이 켜져 있을 때의 긴급 창(ST-010). 서버(#101)는 mock이고, 메시지 형식은 contracts 그대로입니다.
// 끝의 "진행 중 사건 다시 맞추기"는 이슈 #240 완료 조건입니다(앱을 열 때와 실시간 연결이 다시 인증될 때 서버 목록과 맞춤).
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryCookieJar } from "../../mocks/mockServer.js";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";

const T0 = Date.parse("2026-12-08T05:00:00Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  cleanup();
  // 표시한 알림 ID를 기기(localStorage)에 기억하므로 시험마다 비웁니다.
  localStorage.clear();
  vi.useRealTimers();
});

async function logIn(loginId: string) {
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
}

/** 로그인한 홈이 뜨고 실시간 연결까지 이어진 harness */
async function openAs(loginId: string, harness = createHarness()) {
  const view = renderApp("/", harness);
  await logIn(loginId);
  await screen.findByRole("heading", { name: loginId === "TEST-G01" ? "보호자 홈" : loginId === "TEST-W01" ? "대시보드" : "홈" });
  await waitFor(() => expect(harness.server.realtimeSubscribers()).toBeGreaterThan(0));
  return { ...view, harness, server: harness.server };
}

/** ST-020이 열렸는지: 사건 화면의 제목 줄(받는 중 "사건", 받은 뒤 "사건 대응"). 사건 화면 자체의 시험은 features/incident에 있습니다(#131). */
const incidentScreen = () => screen.findByRole("heading", { name: /^사건( 대응)?$/ });

const windowEl = () => screen.queryByRole("alertdialog", { name: "긴급 알림" });
const cards = () => within(screen.getByRole("alertdialog", { name: "긴급 알림" })).getAllByRole("article");

/**
 * 창이 열리고 Modal의 useEffect까지 돈 뒤 창을 돌려줍니다. 창은 DOM에 먼저 보이고 초점 이동·Esc 리스너는 그 뒤의 효과가 걸어서,
 * 창이 보이자마자 초점을 확인하거나 키를 누르면 부하가 있을 때 실패합니다(#578).
 */
async function findReadyWindow() {
  const dialog = await screen.findByRole("alertdialog", { name: "긴급 알림" });
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  return dialog;
}

describe("앱을 보고 있는 중에 새 사건이 생기면 긴급 창이 뜬다", () => {
  it("소리·진동과 함께 화면 전체 창이 뜨고, 카드에 종류·성명·카메라 위치·감지 시각·남은 시간·확인하기가 있다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    expect(windowEl()).toBeNull();
    act(() => void server.incidents.create({ type: "FALL", dueInSec: 42, camera: "거실" }));
    const dialog = await screen.findByRole("alertdialog", { name: "긴급 알림" });
    expect(dialog.getAttribute("data-type")).toBe("full");
    expect(harness.feedback.alerts).toBe(1);
    const card = within(dialog).getByRole("article", { name: /낙상 의심/ });
    expect(within(card).getByText("홍○○")).toBeTruthy();
    expect(within(card).getByText("거실")).toBeTruthy();
    expect(within(card).getByText("14:00")).toBeTruthy(); // 2026-12-08T05:00Z = KST 14:00
    expect(within(card).getByText("0:42")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "확인하기" })).toBeTruthy();
  });

  it("한 건이면 남은 시간 고리와 알약, 지나면 일어날 일 한 줄이 보이고, 보호자는 시간과 카메라 위치를 보지 않는다", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => void server.incidents.create({ type: "FALL", dueInSec: 42, camera: "거실" }));
    const dialog = await screen.findByRole("alertdialog", { name: "긴급 알림" });
    const card = within(dialog).getByRole("article", { name: /낙상 의심/ });
    expect(within(card).getByRole("timer").textContent).toContain("0:42");
    expect(within(card).getByText("즉시 확인이 필요합니다")).toBeTruthy();
    expect(within(card).getByText("지나면 2차 담당자에게 알립니다")).toBeTruthy();
  });

  it("창이 열리면 첫 버튼에 초점이 가고, 뒤 화면으로 Tab이 새지 않는다", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => void server.incidents.create());
    const dialog = await findReadyWindow();
    const first = within(dialog).getByRole("button", { name: "확인하기" });
    expect(document.activeElement).toBe(first);
    const later = within(dialog).getByRole("button", { name: "나중에" });
    later.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    expect(document.documentElement.classList.contains("cn-scroll-lock")).toBe(true);
  });

  it("화면 낭독기에는 창 제목과 함께 '긴급 사건 n건' 안내가 읽힌다", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => void server.incidents.create());
    await screen.findByRole("alertdialog", { name: "긴급 알림" });
    expect(screen.getByRole("status", { name: "긴급 사건 수" }).textContent).toBe("긴급 사건 1건이 있습니다.");
    act(() => void server.incidents.create());
    await waitFor(() => expect(screen.getByRole("status", { name: "긴급 사건 수" }).textContent).toBe("긴급 사건 2건이 있습니다."));
  });
});

describe("카드 순서", () => {
  it("위험 지속 → 상태를 볼 수 없음 → 회복 확인 대기, 같은 묶음은 남은 시간이 짧은 순", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => {
      server.incidents.create({ type: "FALL", status: "RECOVERY_PENDING", timer: "CLOSE_CHECK", dueInSec: 5, recipientName: "회복○" });
      server.incidents.create({ type: "FALL", status: "NOTIFYING_2ND", timer: "UNOBSERVED", dueInSec: 8, recipientName: "상태○" });
      server.incidents.create({ type: "FALL", dueInSec: 50, recipientName: "위험늦음" });
      server.incidents.create({ type: "HELP_REQUEST", dueInSec: 12, recipientName: "위험빠름" });
    });
    await waitFor(() => {
      const names = cards().map((c) => within(c).queryByText(/○|늦음|빠름/)?.textContent);
      expect(names).toEqual(["위험빠름", "위험늦음", "상태○", "회복○"]);
    });
  });

  it("재확인 중인 사건은 마감이 새로 잡혀 다시 와도 남은 시간 대신 재확인 문구를 보인다", async () => {
    const { server } = await openAs("TEST-S01");
    let id = "";
    act(() => {
      id = server.incidents.create({ status: "NOTIFYING_2ND", timer: "RECHECK", dueInSec: 10 }).id;
    });
    await waitFor(() => expect(within(cards()[0]!).getByText("상태를 다시 확인하고 있습니다.")).toBeTruthy());
    expect(within(cards()[0]!).queryByRole("timer")).toBeNull();
    act(() => server.incidents.update(id, { dueAt: new Date(T0 + 20_000).toISOString() }));
    expect(within(cards()[0]!).queryByRole("timer")).toBeNull();
    expect(within(cards()[0]!).queryByText("조치까지")).toBeNull();
  });

  it("담당자가 상태를 확인한 사건은 남은 시간 대신 확인 문구를 보인다", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => {
      const { id } = server.incidents.create({ status: "RECOVERY_PENDING", timer: "CLOSE_CHECK", dueInSec: 500 });
      server.incidents.update(id, { recovery: { by: "STAFF_CONFIRMED", at: new Date(T0).toISOString() } });
    });
    await waitFor(() => expect(within(cards()[0]!).getByText(/담당자가 상태를 확인했습니다\(\d{1,2}:\d{2}\)\. 119 자동 신고를 멈췄습니다/)).toBeTruthy());
    expect(within(cards()[0]!).queryByText(/움직임/)).toBeNull();
    expect(within(cards()[0]!).queryByText("조치까지")).toBeNull();
    // 움직임 물결 그림(`CountRing`의 wave)이 아니라 확인 표시입니다.
    expect(cards()[0]!.querySelector('path[d^="M3 12.5"]')).toBeNull();
    expect(cards()[0]!.querySelector('path[d^="M5 12.5"]')).not.toBeNull();
  });

  it("회복 확인 대기 카드에는 '움직임 확인' 배지, 상태를 볼 수 없음 카드에는 그 글자 배지가 붙는다", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => {
      server.incidents.create({ status: "RECOVERY_PENDING", timer: "CLOSE_CHECK" });
      server.incidents.create({ status: "NOTIFYING_2ND", timer: "UNOBSERVED" });
      server.incidents.create({});
    });
    await waitFor(() => expect(within(cards()[2]!).getByText("움직임 확인")).toBeTruthy());
    expect(cards()).toHaveLength(3);
    expect(within(cards()[0]!).queryByText("움직임 확인")).toBeNull();
    expect(within(cards()[1]!).getByText("상태를 볼 수 없음")).toBeTruthy();
  });

  it("창이 떠 있는 동안 새 사건이 생기면 소리와 함께 카드가 더해진다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    act(() => void server.incidents.create({ recipientName: "첫째" }));
    await waitFor(() => expect(cards()).toHaveLength(1));
    act(() => void server.incidents.create({ recipientName: "둘째" }));
    await waitFor(() => expect(cards()).toHaveLength(2));
    expect(harness.feedback.alerts).toBe(2);
  });

  it("남은 시간은 시간이 흐르면 줄어든다", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => void server.incidents.create({ dueInSec: 42 }));
    await screen.findByText("0:42");
    vi.setSystemTime(T0 + 10_000);
    expect(await screen.findByText("0:32", {}, { timeout: 3000 })).toBeTruthy();
  });
});

describe("나중에와 배너", () => {
  it("'나중에'를 누르면 창이 닫히고 '진행 중 사건 n건' 배너가 남으며, 열람으로 기록하지 않는다", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => {
      server.incidents.create({});
      server.incidents.create({});
    });
    await waitFor(() => expect(cards()).toHaveLength(2));
    const before = server.requests.length;
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "나중에" }));
    expect(windowEl()).toBeNull();
    expect(screen.getByRole("button", { name: "진행 중 사건 2건" })).toBeTruthy();
    // 열람(READ) 보고도, 어떤 서버 호출도 하지 않는다
    expect(server.requests.slice(before)).toEqual([]);
    expect(server.requests.some((r) => r.path.endsWith("/events"))).toBe(false);
  });

  it("한 건일 때 배너는 '○○ 님 낙상 의심, 지금 확인'이고 누르면 그 사건 화면으로 가며 배너는 사라진다", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => void server.incidents.create({}));
    await waitFor(() => expect(cards()).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "나중에" }));
    fireEvent.click(screen.getByRole("button", { name: /님 낙상 의심, 지금 확인$/ }));
    await incidentScreen();
    expect(windowEl()).toBeNull();
    expect(screen.queryByRole("button", { name: /지금 확인$|진행 중 사건/ })).toBeNull();
  });

  it("Esc는 '나중에'와 같다", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => void server.incidents.create({}));
    await findReadyWindow();
    act(() => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(windowEl()).toBeNull();
    expect(screen.getByRole("button", { name: /님 .+, 지금 확인$/ })).toBeTruthy();
  });

  it("닫아 둔 사이에 새 사건이 생기면 소리와 함께 창이 다시 열린다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    act(() => void server.incidents.create({ recipientName: "첫째" }));
    await waitFor(() => expect(cards()).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "나중에" }));
    act(() => void server.incidents.create({ recipientName: "둘째" }));
    await waitFor(() => expect(cards()).toHaveLength(2));
    expect(harness.feedback.alerts).toBe(2);
    expect(screen.queryByRole("button", { name: /진행 중 사건/ })).toBeNull();
  });
});

describe("사건 화면의 배너 (이슈 1038)", () => {
  it("사건 화면에서는 배너를 띄우지 않는다(다른 사건은 그 화면의 '다른 사건 n건' 띠가 알린다)", async () => {
    const { server } = await openAs("TEST-S01");
    let a = "";
    act(() => {
      a = server.incidents.create({ recipientName: "첫째", dueInSec: 10 }).id;
    });
    await waitFor(() => expect(cards()).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "나중에" }));
    await screen.findByRole("button", { name: "첫째 님 낙상 의심, 지금 확인" });
    act(() => router.navigate!(`/incidents/${a}`));
    await incidentScreen();
    expect(screen.queryByRole("button", { name: /지금 확인$|진행 중 사건/ })).toBeNull();
    // 새 사건이 오면 창이 다시 뜨고, "나중에"로 닫으면 보고 있는 사건 말고 하나가 남았다고 알린다.
    act(() => void server.incidents.create({ recipientName: "둘째", dueInSec: 30 }));
    await waitFor(() => expect(cards()).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "나중에" }));
    expect(await screen.findAllByRole("button", { name: "다른 사건 1건" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /지금 확인$|진행 중 사건/ })).toBeNull();
  });
});

describe("확인하기", () => {
  it("그 사건의 ST-020으로 가고 창은 닫힌다. 뒤로 가면 다른 사건이 남아 있을 때만 창으로 돌아온다", async () => {
    const { server } = await openAs("TEST-S01");
    let a = "";
    act(() => {
      a = server.incidents.create({ recipientName: "첫째", dueInSec: 10 }).id;
      server.incidents.create({ recipientName: "둘째", dueInSec: 30 });
    });
    await waitFor(() => expect(cards()).toHaveLength(2));
    fireEvent.click(within(cards()[0]!).getByRole("button", { name: "확인하기" }));
    expect(await incidentScreen()).toBeTruthy();
    expect(windowEl()).toBeNull();
    // ST-020을 떠난다(뒤로 가기)
    act(() => router.navigate!("/cw"));
    expect(await screen.findByRole("alertdialog", { name: "긴급 알림" })).toBeTruthy();
    expect(a).not.toBe("");
  });

  it("보고 있던 사건 화면에서 새 사건으로 뜬 창의 같은 사건 '확인하기'를 눌러도, 뒤로 가면 남은 사건의 창이 돌아온다", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => void server.incidents.create({ recipientName: "첫째", dueInSec: 10 }));
    await waitFor(() => expect(cards()).toHaveLength(1));
    fireEvent.click(within(cards()[0]!).getByRole("button", { name: "확인하기" }));
    await incidentScreen();
    // 첫째 사건 화면에 있는 동안 새 사건이 와서 창이 다시 뜬다
    act(() => void server.incidents.create({ recipientName: "둘째", dueInSec: 30 }));
    await waitFor(() => expect(cards()).toHaveLength(2));
    // 지금 보고 있는 첫째 사건의 확인하기를 누른다(같은 주소)
    const first = cards().find((c) => within(c).queryByText("첫째"))!;
    fireEvent.click(within(first).getByRole("button", { name: "확인하기" }));
    expect(windowEl()).toBeNull();
    // 사건 화면을 떠나면 둘째 사건이 남아 있으므로 창(또는 적어도 배너)이 보여야 한다
    act(() => router.navigate!("/cw"));
    expect(await screen.findByRole("alertdialog", { name: "긴급 알림" })).toBeTruthy();
  });

  it("다른 사건이 없으면 뒤로 가도 창이 뜨지 않는다", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => void server.incidents.create({}));
    await waitFor(() => expect(cards()).toHaveLength(1));
    fireEvent.click(within(cards()[0]!).getByRole("button", { name: "확인하기" }));
    await incidentScreen();
    act(() => router.navigate!("/cw"));
    await screen.findByRole("heading", { name: "홈" });
    expect(windowEl()).toBeNull();
  });
});

describe("조치가 끝난 사건", () => {
  it("끝난 사건의 카드는 빠지고, 남은 카드가 없으면 창이 닫히며 배너도 없다", async () => {
    const { server } = await openAs("TEST-S01");
    let first = "";
    let second = "";
    act(() => {
      first = server.incidents.create({ recipientName: "첫째" }).id;
      second = server.incidents.create({ recipientName: "둘째" }).id;
    });
    await waitFor(() => expect(cards()).toHaveLength(2));
    act(() => server.incidents.close(first, "RESOLVED"));
    await waitFor(() => expect(cards()).toHaveLength(1));
    expect(within(cards()[0]!).getByText("둘째")).toBeTruthy();
    act(() => server.incidents.close(second, "DISMISSED"));
    await waitFor(() => expect(windowEl()).toBeNull());
    expect(screen.queryByRole("button", { name: /진행 중 사건/ })).toBeNull();
  });

  it("119로 넘어간 사건은 조치가 끝난 것이 아니므로 카드가 남는다(명세 01장 4-1: ESCALATED_119 → RESOLVED는 담당자 조치)", async () => {
    const { server } = await openAs("TEST-S01");
    let id = "";
    act(() => void (id = server.incidents.create({ recipientName: "넘어감" }).id));
    await waitFor(() => expect(cards()).toHaveLength(1));
    act(() => server.incidents.update(id, { status: "ESCALATED_119", timer: null }));
    await new Promise((r) => setTimeout(r, 20));
    expect(windowEl()).not.toBeNull();
    expect(within(cards()[0]!).getByText("넘어감")).toBeTruthy();
  });

  it("도움 요청은 만들 때부터 ESCALATED_119이고 위험 지속 카드로 창에 뜬다(명세 05장 ST-010 '진행 중인 낙상·도움 요청')", async () => {
    const { server, harness } = await openAs("TEST-S01");
    act(() => void server.incidents.create({ type: "HELP_REQUEST", status: "ESCALATED_119", timer: "HELP_GRACE", dueInSec: 5 }));
    expect(await screen.findByRole("article", { name: /도움 요청/ })).toBeTruthy();
    expect(harness.feedback.alerts).toBe(1);
  });

  it("'나중에'로 닫아 둔 뒤 모두 끝나면 배너도 사라진다", async () => {
    const { server } = await openAs("TEST-S01");
    let id = "";
    act(() => void (id = server.incidents.create({}).id));
    await waitFor(() => expect(cards()).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "나중에" }));
    act(() => server.incidents.close(id, "DISMISSED"));
    await waitFor(() => expect(screen.queryByRole("button", { name: /진행 중 사건/ })).toBeNull());
  });

  it("상태가 바뀐 사건(2차로 넘어감, 상태를 볼 수 없음)은 소리 없이 카드만 다시 놓인다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    let a = "";
    act(() => {
      a = server.incidents.create({ recipientName: "첫째", dueInSec: 50 }).id;
      server.incidents.create({ recipientName: "둘째", dueInSec: 30 });
    });
    await waitFor(() => expect(cards()).toHaveLength(2));
    expect(within(cards()[0]!).getByText("둘째")).toBeTruthy();
    act(() => server.incidents.update(a, { status: "NOTIFYING_2ND", timer: "UNOBSERVED" }));
    await waitFor(() => expect(within(cards()[1]!).getByText("상태를 볼 수 없음")).toBeTruthy());
    expect(within(cards()[1]!).getByText("첫째")).toBeTruthy();
    expect(harness.feedback.alerts).toBe(2);
  });

  it("상태가 바뀌어 상세를 다시 받는 동안에도 카드의 이름·순서를 지우지 않고, 다시 받기에 실패해도 앞서 받은 내용을 남긴다", async () => {
    const { server } = await openAs("TEST-S01");
    let recovering = "";
    act(() => {
      server.incidents.create({ recipientName: "위험○", dueInSec: 30 });
      recovering = server.incidents.create({ recipientName: "회복○", status: "RECOVERY_PENDING", timer: "CLOSE_CHECK", dueInSec: 5 }).id;
    });
    await waitFor(() => expect(within(cards()[1]!).getByText("회복○")).toBeTruthy());
    // 회복 확인 대기 사건에 상태 변경이 오고(같은 상태로 마감만 바뀜), 상세 다시 받기가 늦게 온다
    server.incidents.holdDetail();
    act(() => server.incidents.update(recovering, { dueAt: new Date(T0 + 20_000).toISOString() }));
    await new Promise((r) => setTimeout(r, 20));
    expect(within(cards()[1]!).getByText("회복○")).toBeTruthy();
    expect(within(cards()[1]!).getByText("움직임 확인")).toBeTruthy();
    await act(async () => server.incidents.releaseDetail());
    // 다시 받기가 실패해도 앞서 받은 이름과 묶음을 남긴다
    server.incidents.failDetail(true);
    act(() => server.incidents.update(recovering, { dueAt: new Date(T0 + 25_000).toISOString() }));
    await new Promise((r) => setTimeout(r, 20));
    expect(within(cards()[1]!).getByText("회복○")).toBeTruthy();
    expect(within(cards()[1]!).queryByText("사건 정보를 불러오지 못했습니다")).toBeNull();
  });

  it("끝났다는 알림이 상세 조회보다 먼저 와도, 늦게 도착한 상세가 카드를 되살리지 않는다", async () => {
    const { server } = await openAs("TEST-S01");
    server.incidents.holdDetail();
    let id = "";
    act(() => void (id = server.incidents.create({}).id));
    act(() => server.incidents.close(id, "RESOLVED"));
    await act(async () => server.incidents.releaseDetail());
    await new Promise((r) => setTimeout(r, 20));
    expect(windowEl()).toBeNull();
  });
});

describe("상세를 받지 못해도 놓치지 않는다", () => {
  it("상세 조회가 실패해도 창이 뜨고 카드의 확인하기로 그 사건에 갈 수 있다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    server.incidents.failDetail(true);
    let id = "";
    act(() => void (id = server.incidents.create({}).id));
    const card = await screen.findByRole("article", { name: /긴급 사건/ });
    expect(harness.feedback.alerts).toBe(1);
    // 이름·위치를 모르므로 보이지 않고, 글자로 알린다
    expect(within(card).getByText("사건 정보를 불러오지 못했습니다")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "확인하기" }));
    expect(await incidentScreen()).toBeTruthy();
    expect(id).not.toBe("");
  });
});

describe("푸시 데이터(FCM 형식)로 받은 알림", () => {
  const NOTIF = "30000000-0000-4000-8000-000000000001";

  it("긴급 채널 푸시를 받으면 사건 카드를 더해 창을 띄우고, 같은 알림 ID가 다시 오면 한 번만 띄운다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    const incident = server.incidents.create({ silent: true }); // 서버에는 있지만 WebSocket 알림은 보내지 않음
    act(() => server.emitPush({ notificationId: NOTIF, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId: incident.id, ackToken: "a", recipientId: incident.recipientId }));
    await waitFor(() => expect(cards()).toHaveLength(1));
    act(() => server.emitPush({ notificationId: NOTIF, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId: incident.id, ackToken: "a", recipientId: incident.recipientId }));
    await new Promise((r) => setTimeout(r, 20));
    expect(cards()).toHaveLength(1);
    expect(harness.feedback.alerts).toBe(1);
  });

  it("같은 사건의 새 알림(상태를 볼 수 없음)은 카드를 하나 더 만들지 않고 그 카드를 바꾼다", async () => {
    const { server } = await openAs("TEST-S01");
    const incident = server.incidents.create({});
    await waitFor(() => expect(cards()).toHaveLength(1));
    server.incidents.update(incident.id, { status: "NOTIFYING_2ND", timer: "UNOBSERVED" }, { silent: true });
    act(() => server.emitPush({ notificationId: "30000000-0000-4000-8000-000000000002", type: "INCIDENT_UNOBSERVED", channel: "EMERGENCY", incidentId: incident.id }));
    await waitFor(() => expect(within(cards()[0]!).getByText("상태를 볼 수 없음")).toBeTruthy());
    expect(cards()).toHaveLength(1);
  });

  it("일반 채널 푸시는 창 없이 위쪽 띠로 고정 문구만 보이고(이름 없음), 닫을 수 있다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    act(() => server.emitPush({ notificationId: NOTIF, type: "REPORT_DELIVERED", channel: "GENERAL" }));
    const strip = await screen.findByRole("status", { name: "일반 알림" });
    expect(strip.textContent).toContain("새 알림이 있습니다");
    expect(strip.textContent).not.toMatch(/홍|김|이○○/);
    expect(windowEl()).toBeNull();
    expect(harness.feedback.alerts).toBe(0);
    fireEvent.click(within(strip).getByRole("button", { name: "닫기" }));
    expect(screen.queryByRole("status", { name: "일반 알림" })).toBeNull();
  });

  it("형식에 맞지 않는 푸시 데이터는 무시한다", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => server.emitPush({ notificationId: "not-a-uuid", type: "INCIDENT_STEP", channel: "EMERGENCY" } as never));
    await new Promise((r) => setTimeout(r, 20));
    expect(windowEl()).toBeNull();
  });
});

describe("보호자", () => {
  it("같은 창을 '확인이 필요합니다' 문구로 띄우고, 확인하기는 GD-020으로 간다(카메라·남은 시간 없음)", async () => {
    const { server } = await openAs("TEST-G01");
    act(() => void server.incidents.create({ recipientName: "홍○○", camera: "거실", dueInSec: 30 }));
    const dialog = await screen.findByRole("alertdialog", { name: "확인이 필요합니다" });
    const card = within(dialog).getByRole("article");
    expect(within(card).getByText("홍○○")).toBeTruthy();
    expect(within(card).queryByText("거실")).toBeNull();
    expect(within(card).queryByText("남은 시간")).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "확인하기" }));
    expect(await screen.findByRole("heading", { name: "담당자 대응 현황" })).toBeTruthy();
  });
});

describe("사건을 보지 못하는 경우와 계정이 바뀔 때", () => {
  it("로그인하기 전에는 실시간 연결을 하지 않는다", async () => {
    const harness = createHarness();
    renderApp("/", harness);
    await screen.findByLabelText("로그인 ID");
    expect(harness.server.realtimeSubscribers()).toBe(0);
  });

  it("승인 대기 계정은 연결하지 않는다", async () => {
    const pending = createHarness();
    renderApp("/", pending);
    await logIn("TEST-P01");
    await screen.findByText("관리자 승인을 기다리는 중입니다");
    expect(pending.server.realtimeSubscribers()).toBe(0);
  });

  it("로그아웃하면 연결을 닫는다", async () => {
    const { server } = await openAs("TEST-S01");
    fireEvent.click(screen.getByRole("button", { name: "내 정보" }));
    fireEvent.click(await screen.findByRole("button", { name: "로그아웃" }));
    const confirm = await screen.findByRole("dialog", { name: "로그아웃" });
    fireEvent.click(within(confirm).getByRole("button", { name: "로그아웃" }));
    await screen.findByRole("button", { name: "로그인" });
    expect(server.realtimeSubscribers()).toBe(0);
  });

  it("로그아웃하고 다른 계정으로 로그인하면 앞 계정의 카드와 배너가 남지 않는다", async () => {
    const { server } = await openAs("TEST-S01");
    let mine!: { isAssigned: boolean };
    act(() => void (mine = server.incidents.create({ recipientName: "앞사람대상" })));
    await waitFor(() => expect(cards()).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "나중에" }));
    expect(screen.getByRole("button", { name: /님 .+, 지금 확인$/ })).toBeTruthy();
    // 배너 때문에 가려진 메뉴 대신 주소로 내 정보에 갑니다.
    act(() => router.navigate!("/me"));
    fireEvent.click(await screen.findByRole("button", { name: "로그아웃" }));
    const confirm = await screen.findByRole("dialog", { name: "로그아웃" });
    fireEvent.click(within(confirm).getByRole("button", { name: "로그아웃" }));
    await screen.findByRole("button", { name: "로그인" });
    expect(screen.queryByRole("button", { name: /진행 중 사건/ })).toBeNull();
    // mock의 사건은 모든 계정에 같이 보이므로, 다음 계정에게는 배정되지 않은 사건으로 바꿉니다(로그인하면 진행 중 사건 목록을 맞추기 때문, #240).
    mine.isAssigned = false;
    await logIn("TEST-S02");
    await screen.findByRole("heading", { name: "홈" });
    await waitFor(() => expect(server.realtimeSubscribers()).toBeGreaterThan(0));
    expect(screen.queryByRole("button", { name: /진행 중 사건/ })).toBeNull();
    expect(windowEl()).toBeNull();
    expect(screen.queryByText("앞사람대상")).toBeNull();
  });
});

describe("진행 중 사건 다시 맞추기 (이슈 240)", () => {
  const banner = (n: number) => screen.findByRole("button", { name: n === 1 ? /님 .+, 지금 확인$|^진행 중 사건 1건$/ : `진행 중 사건 ${n}건` });
  const waitForListCalls = (server: { requests: Array<{ method: string; path: string }> }, atLeast: number) =>
    waitFor(() => expect(server.requests.filter((r) => r.method === "GET" && r.path.startsWith("/incidents?")).length).toBeGreaterThanOrEqual(atLeast));
  const logOut = async () => {
    act(() => router.navigate!("/me"));
    fireEvent.click(await screen.findByRole("button", { name: "로그아웃" }));
    const confirm = await screen.findByRole("dialog", { name: "로그아웃" });
    fireEvent.click(within(confirm).getByRole("button", { name: "로그아웃" }));
    await screen.findByRole("button", { name: "로그인" });
  };

  it("진행 중 사건이 있는 상태에서 로그인하면 소리와 창 없이 카드와 '진행 중 사건 n건' 배너가 보이고, 배너를 누르면 창이 열린다", async () => {
    const harness = createHarness();
    harness.server.incidents.create({ silent: true, recipientName: "먼저", dueInSec: 10 });
    harness.server.incidents.create({ silent: true, recipientName: "나중", dueInSec: 30 });
    await openAs("TEST-S01", harness);
    await banner(2);
    expect(windowEl()).toBeNull();
    expect(harness.feedback.alerts).toBe(0);
    // 여러 건이면 사건 목록(ST-030)으로 갑니다(명세 05장 1장 배너 문단).
    fireEvent.click(screen.getByRole("button", { name: "진행 중 사건 2건" }));
    await screen.findByRole("heading", { name: "사건 목록" });
    expect(windowEl()).toBeNull();
    expect(harness.feedback.alerts).toBe(0);
  });

  it("PC 브라우저를 새로 고쳐 앱을 새로 열어도(쿠키로 세션을 이음) 같은 카드와 배너가 보인다", async () => {
    const cookieJar = createMemoryCookieJar();
    const first = createHarness({ cookieJar });
    const view = await openAs("TEST-S01", first);
    view.unmount();
    first.server.incidents.create({ silent: true, recipientName: "새로고침" });
    const reopened = createHarness({ cookieJar, server: first.server });
    renderApp("/", reopened);
    await screen.findByRole("heading", { name: "홈" });
    await banner(1);
    expect(windowEl()).toBeNull();
    expect(reopened.feedback.alerts).toBe(0);
  });

  it("끊긴 사이 생긴 새 사건은 다시 인증된 뒤 소리와 함께 창에 카드로 뜨고, 끊긴 사이 끝난 사건의 카드는 빠진다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    let ended = "";
    act(() => void (ended = server.incidents.create({ recipientName: "끝날사건" }).id));
    await waitFor(() => expect(cards()).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "나중에" }));
    expect(harness.feedback.alerts).toBe(1);

    server.dropRealtime();
    server.incidents.close(ended, "RESOLVED"); // 끊겨 있어 알림이 오지 않습니다
    server.incidents.create({ recipientName: "끊긴사이" });
    await new Promise((r) => setTimeout(r, 20));
    expect(windowEl()).toBeNull();

    act(() => server.restoreRealtime());
    await screen.findByRole("alertdialog", { name: "긴급 알림" });
    await waitFor(() => expect(cards()).toHaveLength(1));
    expect(within(cards()[0]!).getByText("끊긴사이")).toBeTruthy();
    expect(within(cards()[0]!).queryByText("끝날사건")).toBeNull(); // 끝난 사건은 홈에 회색 "대응 중" 카드(#158)로 남을 수 있어 창 안의 카드만 봅니다
    expect(harness.feedback.alerts).toBe(2);
  });

  it("끊긴 사이 사건이 모두 끝났으면 다시 인증된 뒤 카드가 빠지고 창과 배너가 사라진다", async () => {
    const { server } = await openAs("TEST-S01");
    let id = "";
    act(() => void (id = server.incidents.create({}).id));
    await waitFor(() => expect(cards()).toHaveLength(1));
    server.dropRealtime();
    server.incidents.close(id, "DISMISSED");
    act(() => server.restoreRealtime());
    await waitFor(() => expect(windowEl()).toBeNull());
    expect(screen.queryByRole("button", { name: /진행 중 사건/ })).toBeNull();
  });

  it("끊긴 사이 새 사건이 여럿이어도 소리는 한 번이고, 이미 알던 사건은 다시 소리를 내지 않는다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    act(() => void server.incidents.create({ recipientName: "알던사건" }));
    await waitFor(() => expect(cards()).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "나중에" }));
    act(() => server.emitAuthenticated()); // 토큰을 바꿔 다시 인증됐을 뿐 달라진 것이 없음
    await new Promise((r) => setTimeout(r, 30));
    expect(harness.feedback.alerts).toBe(1);
    expect(windowEl()).toBeNull();

    server.dropRealtime();
    server.incidents.create({ recipientName: "둘째" });
    server.incidents.create({ recipientName: "셋째" });
    act(() => server.restoreRealtime());
    await waitFor(() => expect(cards()).toHaveLength(3));
    expect(harness.feedback.alerts).toBe(2);
  });

  it("2차로 넘어와 처음 보는 사건도 끊긴 사이 생긴 것으로 보고 소리와 함께 띄운다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    server.dropRealtime();
    server.incidents.create({ status: "NOTIFYING_2ND", timer: "READ", recipientName: "두번째단계" });
    act(() => server.restoreRealtime());
    await screen.findByRole("alertdialog", { name: "긴급 알림" });
    expect(within(cards()[0]!).getByText("두번째단계")).toBeTruthy();
    expect(harness.feedback.alerts).toBe(1);
  });

  it("목록 조회가 실패하면 기존 카드가 그대로 남고, 다음 인증 때 다시 맞춘다", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => router.navigate!("/cw/visit-logs")); // 홈의 사건 카드(#158)도 목록을 받으므로, 이 시험은 목록을 받지 않는 화면에서 맞추기만 본다
    let id = "";
    act(() => void (id = server.incidents.create({ recipientName: "남는카드" }).id));
    await waitFor(() => expect(cards()).toHaveLength(1));
    server.dropRealtime();
    server.incidents.close(id, "RESOLVED");
    server.failNextLists(1);
    const before = server.requests.length;
    act(() => server.restoreRealtime());
    await waitFor(() => expect(server.requests.slice(before).some((r) => r.path.startsWith("/incidents?"))).toBe(true));
    await new Promise((r) => setTimeout(r, 30));
    expect(within(cards()[0]!).getByText("남는카드")).toBeTruthy();
    act(() => server.emitAuthenticated());
    await waitFor(() => expect(windowEl()).toBeNull());
  });

  it("목록 응답이 늦게 와도 요청 뒤 INCIDENT_UPDATED로 받은 상태를 덮지 않고, 목록에 있던 다른 사건은 더한다", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => router.navigate!("/cw/visit-logs")); // 홈의 사건 카드(#158)도 목록을 받으므로, 목록을 받지 않는 화면에서 맞추기만 본다
    let first = "";
    act(() => void (first = server.incidents.create({ recipientName: "곧끝남" }).id));
    await waitFor(() => expect(cards()).toHaveLength(1));
    // 이 시점의 서버 목록: 곧끝남 + 목록에만 있는 사건
    server.incidents.create({ silent: true, recipientName: "목록에만" });
    server.holdLists();
    act(() => server.emitAuthenticated());
    await waitForListCalls(server, 2);
    // 목록 요청을 보낸 뒤: 곧끝남은 끝나고(알림으로 카드가 빠짐), 새 사건이 알림으로 옴
    act(() => server.incidents.close(first, "RESOLVED"));
    act(() => void server.incidents.create({ recipientName: "요청뒤새사건" }));
    await waitFor(() => expect(screen.queryByText("곧끝남")).toBeNull());
    server.releaseLists();
    await waitFor(() => expect(screen.queryByText("목록에만")).not.toBeNull());
    await waitFor(() => expect(cards()).toHaveLength(2));
    // 늦게 온 목록(곧끝남 진행 중, 요청뒤새사건 없음)이 요청 뒤 받은 갱신을 덮지 않는다
    expect(screen.queryByText("곧끝남")).toBeNull();
    expect(screen.queryByText("요청뒤새사건")).not.toBeNull();
  });

  it("맞추는 동안 이미 받은 카드의 상세를 지우지 않고, 열람·도착 보고는 하지 않으며 목록·상세 조회만 한다", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => void server.incidents.create({ recipientName: "지키는이름", dueInSec: 30 }));
    await waitFor(() => expect(cards()).toHaveLength(1));
    const before = server.requests.length;
    server.incidents.holdDetail();
    act(() => server.emitAuthenticated());
    await waitFor(() => expect(server.requests.slice(before).some((r) => /^\/incidents\/[^/?]+$/.test(r.path))).toBe(true));
    await waitFor(() => expect(screen.getAllByText("지키는이름").length).toBeGreaterThan(0));
    expect(within(cards()[0]!).getByText("지키는이름")).toBeTruthy();
    await act(async () => server.incidents.releaseDetail());
    await new Promise((r) => setTimeout(r, 20));
    const sent = server.requests.slice(before);
    expect(sent.every((r) => r.method === "GET" && r.path.startsWith("/incidents"))).toBe(true);
    expect(server.requests.some((r) => r.path.endsWith("/events"))).toBe(false);
    expect(server.notificationEvents).toEqual([]);
  });

  it("로그아웃 뒤에 맞추기 응답이 도착해도 다음 계정의 화면에 앞 계정의 카드·배너가 생기지 않는다", async () => {
    const harness = createHarness();
    const mine = harness.server.incidents.create({ silent: true, recipientName: "앞계정사건" });
    harness.server.holdLists();
    const { server } = await openAs("TEST-S01", harness);
    await waitForListCalls(server, 1); // 앞 계정의 목록 응답이 붙들려 있다(내용은 요청 시점 그대로: 앞계정사건 포함)
    await logOut();
    mine.isAssigned = false; // 다음 계정에게는 배정되지 않은 사건
    await logIn("TEST-S02");
    await screen.findByRole("heading", { name: "홈" });
    await waitFor(() => expect(server.realtimeSubscribers()).toBeGreaterThan(0));
    await act(async () => server.releaseLists());
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole("button", { name: /진행 중 사건/ })).toBeNull();
    expect(windowEl()).toBeNull();
    expect(screen.queryByText("앞계정사건")).toBeNull();
  });

  it("로그아웃 뒤에 도착한 맞추기 응답은 새 사건이 들어 있어도 소리를 내지 않는다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    await new Promise((r) => setTimeout(r, 30)); // 앱을 열 때의 맞추기가 끝나 있음
    server.incidents.create({ silent: true, recipientName: "늦게옴" });
    server.holdLists();
    act(() => server.emitAuthenticated());
    await waitFor(() => expect(server.requests.filter((r) => r.path.startsWith("/incidents?")).length).toBeGreaterThanOrEqual(3));
    await logOut();
    await act(async () => server.releaseLists());
    await new Promise((r) => setTimeout(r, 30));
    expect(harness.feedback.alerts).toBe(0);
    expect(windowEl()).toBeNull();
  });

  it("보호자는 목록을 받을 수 없어도(mock은 403) 알림으로 받은 카드를 그대로 두고 오류 화면을 만들지 않는다", async () => {
    const { server } = await openAs("TEST-G01");
    act(() => void server.incidents.create({ recipientName: "보호대상" }));
    await screen.findByRole("alertdialog", { name: "확인이 필요합니다" });
    act(() => server.emitAuthenticated());
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByRole("alertdialog", { name: "확인이 필요합니다" })).toBeTruthy();
    expect(screen.getByText("보호대상")).toBeTruthy();
  });
});

// 이슈 #405: 서버는 새 사건(`isNew`)을 배정 담당자 모두에게 알립니다(1차 단계의 2차 담당자 포함). 앱은 사건 상세의 `myNotification`(#314,
// 자기에게 간 체인 알림)이 있을 때만 소리·창을 냅니다(명세 05장 ST-010). mock의 `myNotification: false`가 "아직 알림을 받지 않은 배정 담당자"이고,
// 기본(참)은 알림을 받은 1차 담당자입니다.
describe("자기에게 체인 알림이 간 사건만 소리·창으로 알린다 (이슈 405)", () => {
  /** 2차로 넘어가며 이 담당자에게 간 체인 알림 */
  const SECOND = "31000000-0000-4000-8000-0000000000aa";
  const banner = (n: number) => screen.findByRole("button", { name: n === 1 ? /님 .+, 지금 확인$|^진행 중 사건 1건$/ : `진행 중 사건 ${n}건` });
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const toSecondStage = (dueInSec: number) => ({
    status: "NOTIFYING_2ND" as const,
    timer: "READ" as const,
    myNotificationId: SECOND,
    dueAt: new Date(Date.now() + dueInSec * 1000).toISOString(),
  });

  it("1차 단계에 새 사건을 받은 2차 담당자(내 알림 없음)는 소리·창 없이 카드와 배너만 생긴다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    act(() => void server.incidents.create({ myNotification: false, dueInSec: 5, recipientName: "이차대기" }));
    await banner(1);
    await waitFor(() => expect(server.requests.some((r) => /^\/incidents\/[^/?]+$/.test(r.path))).toBe(true));
    await settle();
    expect(windowEl()).toBeNull();
    expect(harness.feedback.alerts).toBe(0);
    // 카드는 있다: 배너(이름이 보임)를 누르면 그 사건 화면으로 간다(1차 단계에 미리 보는 것은 허용)
    fireEvent.click(screen.getByRole("button", { name: "이차대기 님 낙상 의심, 지금 확인" }));
    await incidentScreen();
    expect(harness.feedback.alerts).toBe(0);
  });

  it("2차로 넘어가 내 알림이 생기면 그때 소리·창이 한 번 뜨고, 남은 시간은 2차 마감이다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    let id = "";
    act(() => void (id = server.incidents.create({ myNotification: false, dueInSec: 5 }).id));
    await banner(1);
    await settle();
    expect(harness.feedback.alerts).toBe(0);

    act(() => server.incidents.update(id, toSecondStage(60)));
    const dialog = await screen.findByRole("alertdialog", { name: "긴급 알림" });
    await waitFor(() => expect(within(dialog).getByText("1:00")).toBeTruthy());
    expect(within(dialog).queryByText("0:05")).toBeNull();
    expect(harness.feedback.alerts).toBe(1);

    // 같은 사건의 다음 갱신(확인 → 조치 타이머)과 같은 사건의 긴급 푸시에는 소리를 다시 내지 않는다(#125)
    act(() => server.incidents.update(id, { timer: "ACTION" }));
    act(() => server.emitPush({ notificationId: SECOND, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId: id }));
    await settle();
    expect(harness.feedback.alerts).toBe(1);
    expect(cards()).toHaveLength(1);
  });

  it("1차 담당자(내 알림 있음)는 지금처럼 새 사건에서 바로 소리·창이 뜨고, 2차로 넘어가도 다시 울리지 않는다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    let id = "";
    act(() => void (id = server.incidents.create({ dueInSec: 5 }).id));
    const dialog = await screen.findByRole("alertdialog", { name: "긴급 알림" });
    await waitFor(() => expect(within(dialog).getByText("0:05")).toBeTruthy());
    expect(harness.feedback.alerts).toBe(1);
    // 1차 담당자의 myNotification은 2차로 넘어가도 자기 1차 알림 그대로다(서버 #314 시험과 같음)
    act(() => server.incidents.update(id, { status: "NOTIFYING_2ND", timer: "READ" }));
    await settle();
    expect(harness.feedback.alerts).toBe(1);
    expect(cards()).toHaveLength(1);
  });

  it("1차 단계에 카드만 받은 뒤 2차 긴급 푸시가 먼저 오면 그때 소리·창이 한 번 뜨고, 뒤이은 INCIDENT_UPDATED에는 다시 울리지 않는다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    let id = "";
    act(() => void (id = server.incidents.create({ myNotification: false }).id));
    await banner(1);
    await settle();
    server.incidents.update(id, toSecondStage(60), { silent: true });
    act(() => server.emitPush({ notificationId: SECOND, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId: id }));
    await screen.findByRole("alertdialog", { name: "긴급 알림" });
    expect(harness.feedback.alerts).toBe(1);
    act(() => server.incidents.update(id, { timer: "READ" }));
    await settle();
    expect(harness.feedback.alerts).toBe(1);
  });

  it("2차로 넘어가 뜬 창의 확인하기로 사건 화면에 들어가면 사건 상세의 2차 알림 ID(myNotification)로 READ를 보낸다(이슈 314)", async () => {
    const { server } = await openAs("TEST-S01");
    let id = "";
    act(() => void (id = server.incidents.create({ myNotification: false }).id));
    await banner(1);
    act(() => server.incidents.update(id, toSecondStage(60)));
    const dialog = await screen.findByRole("alertdialog", { name: "긴급 알림" });
    await waitFor(() => expect(within(dialog).getByText("1:00")).toBeTruthy());
    fireEvent.click(within(dialog).getByRole("button", { name: "확인하기" }));
    await incidentScreen();
    await waitFor(() => expect(server.notificationEvents).toEqual([{ notificationId: SECOND, status: "READ" }]));
  });

  it("앱을 열 때 1차 단계였던 사건(내 알림 없음)은 소리 없이 배너로 두고, 끊긴 사이 2차로 넘어와 내 알림이 생겼으면 다시 인증된 뒤 소리·창이 한 번 뜬다(이슈 240)", async () => {
    const harness = createHarness();
    const incident = harness.server.incidents.create({ silent: true, myNotification: false, recipientName: "열때있음" });
    const { server } = await openAs("TEST-S01", harness);
    await banner(1);
    await settle();
    expect(harness.feedback.alerts).toBe(0);

    server.dropRealtime();
    server.incidents.update(incident.id, toSecondStage(60), { silent: true });
    act(() => server.restoreRealtime());
    const dialog = await screen.findByRole("alertdialog", { name: "긴급 알림" });
    await waitFor(() => expect(within(dialog).getByText("1:00")).toBeTruthy());
    expect(harness.feedback.alerts).toBe(1);
    act(() => server.emitAuthenticated()); // 달라진 것 없이 다시 인증
    await settle();
    expect(harness.feedback.alerts).toBe(1);
  });

  it("앱을 열 때 이미 내 알림을 받아 있던 사건은 다시 맞추기에서도, 같은 사건의 푸시에도 소리를 내지 않는다(이슈 240)", async () => {
    const harness = createHarness();
    const incident = harness.server.incidents.create({ silent: true, recipientName: "받아있음" });
    const { server } = await openAs("TEST-S01", harness);
    await banner(1);
    await settle();
    act(() => server.emitAuthenticated());
    act(() => server.emitPush({ notificationId: incident.myNotificationId!, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId: incident.id }));
    await settle();
    expect(harness.feedback.alerts).toBe(0);
    expect(windowEl()).toBeNull();
  });

  it("끊긴 사이 생긴 새 사건은 내 알림이 있는 것만 소리(한 번)와 창으로 알리고, 내 알림이 없는 사건은 카드만 더한다(이슈 240)", async () => {
    const { server, harness } = await openAs("TEST-S01");
    await settle();
    server.dropRealtime();
    server.incidents.create({ recipientName: "내사건" });
    server.incidents.create({ myNotification: false, recipientName: "남은사건" });
    act(() => server.restoreRealtime());
    await screen.findByRole("alertdialog", { name: "긴급 알림" });
    await waitFor(() => expect(cards()).toHaveLength(2));
    expect(harness.feedback.alerts).toBe(1);

    // 내 알림이 없던 사건만 끊긴 사이에 있었다면 소리·창이 없다
    fireEvent.click(screen.getByRole("button", { name: "나중에" }));
    server.dropRealtime();
    server.incidents.create({ myNotification: false, recipientName: "또남은사건" });
    act(() => server.restoreRealtime());
    await banner(3);
    await settle();
    expect(harness.feedback.alerts).toBe(1);
    expect(windowEl()).toBeNull();
  });

  it("보호자는 myNotification과 상관없이 지금처럼 새 사건에서 바로 소리·창이 뜬다", async () => {
    const { server, harness } = await openAs("TEST-G01");
    act(() => void server.incidents.create({ myNotification: false, recipientName: "보호대상" }));
    await screen.findByRole("alertdialog", { name: "확인이 필요합니다" });
    expect(harness.feedback.alerts).toBe(1);
  });
});

// 이슈 #405 검토(PR #433) 뒤 보강: 자기 알림 기준이 긴급을 놓치게 만들지 않는지.
describe("자기 알림 기준이 긴급을 놓치지 않는다 (이슈 405 보강)", () => {
  const SECOND = "31000000-0000-4000-8000-0000000000bb";
  const banner = (n: number) => screen.findByRole("button", { name: n === 1 ? /님 .+, 지금 확인$|^진행 중 사건 1건$/ : `진행 중 사건 ${n}건` });
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const toSecondStage = { status: "NOTIFYING_2ND" as const, timer: "READ" as const, myNotificationId: SECOND };

  it("재확인 전 늦은 기록(체인 단계 없음, myNotification 없음)의 새 사건은 1·2차 담당자 모두 지금처럼 바로 소리·창이 뜨고, 재확인 뒤 1차가 시작돼도 다시 울리지 않는다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    let id = "";
    act(() => void (id = server.incidents.create({ lateRecord: true, recipientName: "늦은기록" }).id));
    const dialog = await screen.findByRole("alertdialog", { name: "긴급 알림" });
    await waitFor(() => expect(within(dialog).getByText("늦은기록")).toBeTruthy());
    expect(harness.feedback.alerts).toBe(1);
    act(() => server.incidents.update(id, { step: 1, timer: "READ", myNotificationId: SECOND }));
    await settle();
    expect(harness.feedback.alerts).toBe(1);
  });

  it("새 사건의 상세 요청이 같은 사건의 갱신 요청에 밀려나고 그 요청마저 실패해도, 놓치지 않게 소리·창으로 알린다", async () => {
    const { server, harness } = await openAs("TEST-S01");
    server.incidents.failDetail(true);
    act(() => {
      const { id } = server.incidents.create({ myNotification: false });
      server.incidents.update(id, { timer: "ACTION" });
    });
    await screen.findByRole("alertdialog", { name: "긴급 알림" });
    await screen.findByText("사건 정보를 불러오지 못했습니다");
    expect(harness.feedback.alerts).toBe(1);
  });

  it("앱을 열 때 있던 사건의 상세를 받지 못했어도, 나중에 2차로 넘어와 내 알림이 생기면 소리·창이 한 번 뜬다", async () => {
    const harness = createHarness();
    const incident = harness.server.incidents.create({ silent: true, myNotification: false });
    harness.server.incidents.failDetail(true);
    const { server } = await openAs("TEST-S01", harness);
    await banner(1);
    await waitFor(() => expect(server.requests.some((r) => /^\/incidents\/[^/?]+$/.test(r.path))).toBe(true));
    await settle();
    expect(harness.feedback.alerts).toBe(0);
    server.incidents.failDetail(false);
    act(() => server.incidents.update(incident.id, toSecondStage));
    await screen.findByRole("alertdialog", { name: "긴급 알림" });
    expect(harness.feedback.alerts).toBe(1);
  });

  it("앱을 열 때 있던 사건의 상세가 오기 전에 2차로 넘어간 갱신이 먼저 와도, 그 갱신으로 생긴 내 알림을 소리·창으로 알린다", async () => {
    const harness = createHarness();
    const incident = harness.server.incidents.create({ silent: true, myNotification: false });
    harness.server.incidents.holdDetail(); // 앱을 열 때의 상세(내 알림 없음)를 붙들어 둔다
    const { server } = await openAs("TEST-S01", harness);
    await waitFor(() => expect(server.requests.some((r) => /^\/incidents\/[^/?]+$/.test(r.path))).toBe(true));
    act(() => server.incidents.update(incident.id, toSecondStage)); // 이 갱신의 상세에는 2차 알림이 있다
    await act(async () => server.incidents.releaseDetail());
    await screen.findByRole("alertdialog", { name: "긴급 알림" });
    await settle();
    expect(harness.feedback.alerts).toBe(1);
  });
});

describe("묶음 알림을 눌러 들어오면 긴급 창이 열린다 (이슈 181)", () => {
  it("'나중에'로 닫아 둔 창이 열림 표시가 실린 이동으로 다시 열리고, 사건별 카드와 확인하기가 그대로 있다", async () => {
    const { server } = await openAs("TEST-S01");
    act(() => {
      server.incidents.create({ type: "FALL", dueInSec: 50, recipientName: "하나○" });
      server.incidents.create({ type: "HELP_REQUEST", dueInSec: 40, recipientName: "둘○" });
    });
    await findReadyWindow();
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "긴급 알림" })).getByRole("button", { name: "나중에" }));
    await waitFor(() => expect(windowEl()).toBeNull());
    act(() => router.navigate!("/cw", { state: { openEmergencyWindow: true } }));
    await findReadyWindow();
    expect(cards()).toHaveLength(2);
    expect(within(screen.getByRole("alertdialog", { name: "긴급 알림" })).getAllByRole("button", { name: "확인하기" })).toHaveLength(2);
  });
});
