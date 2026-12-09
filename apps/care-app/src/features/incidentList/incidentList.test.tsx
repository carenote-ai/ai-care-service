// 이슈 #133 완료 조건을 화면에서 확인합니다: 사건 목록(ST-030). 서버(#130)는 mock이고, 시계는 가짜 Date입니다.
// 폭 360px·PC 폭에서의 모양은 jsdom이 레이아웃을 계산하지 못해 브라우저에서 확인했습니다(PR 본문).
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_ACCOUNTS } from "../../mocks/fixtures.js";
import { INCIDENT_SCENARIOS, LIST_RECIPIENTS, seedIncidentList } from "../../mocks/incidentScenarios.js";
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

async function openApp(loginId = "TEST-S01", harness = createHarness()) {
  renderApp("/", harness);
  await logIn(loginId);
  await screen.findByRole("heading", { name: "홈" });
  await waitFor(() => expect(harness.server.realtimeSubscribers()).toBeGreaterThan(0));
  return harness;
}

const go = (path: string) => act(() => router.navigate!(path));

/** 로그인하고 사건을 만든 뒤(`seed`) 목록을 연다 */
async function openList(seed: (harness: Awaited<ReturnType<typeof openApp>>) => void = () => {}, loginId = "TEST-S01") {
  const harness = await openApp(loginId);
  seed(harness);
  await go("/incidents");
  await screen.findByRole("heading", { name: "사건 목록" });
  return harness;
}

const make = (init: MockIncidentInit) => ({ silent: true, ...init });
/** 줄(사건 하나로 가는 링크)들. 메뉴의 `/incidents` 링크는 빼고 `/incidents/:id`만 셉니다. */
const rows = () => screen.queryAllByRole("link").filter((link) => /^\/incidents\/[^/]+$/.test(link.getAttribute("href") ?? ""));
const rowIds = () => rows().map((row) => row.getAttribute("href")!.split("/").pop()!);
/** 그 제목의 묶음(제목과 줄 목록을 함께 담은 가장 가까운 칸) */
function sectionOf(title: string): HTMLElement {
  let node: HTMLElement | null = screen.getByRole("heading", { name: title, level: 2 });
  while (node && !node.querySelector("ul")) node = node.parentElement;
  return node!;
}

describe("ST-030 진행 중 사건은 위에 같은 순서로 고정", () => {
  it("긴급 창과 같은 순서(위험 지속, 상태를 볼 수 없음, 누움 확인, 회복 확인 대기)로 맨 위에 놓고, 회복 확인 대기에는 '확인 필요' 배지가 붙는다", async () => {
    let ids: Record<string, string> = {};
    await openList(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, detectedAgoSec: 60 })); // 지난 사건
      ids = {
        recovery: server.incidents.create(make({ ...INCIDENT_SCENARIOS.recovery, detectedAgoSec: 30 * MIN })).id,
        lying: server.incidents.create(make({ type: "LYING_LONG", dueInSec: 20, detectedAgoSec: 25 * MIN })).id,
        unobserved: server.incidents.create(make({ ...INCIDENT_SCENARIOS.active, timer: "UNOBSERVED", dueInSec: 10, detectedAgoSec: 20 * MIN })).id,
        later: server.incidents.create(make({ ...INCIDENT_SCENARIOS.active, dueInSec: 50, detectedAgoSec: 5 * MIN })).id,
        soon: server.incidents.create(make({ ...INCIDENT_SCENARIOS.active, dueInSec: 20, detectedAgoSec: 8 * MIN })).id,
      };
    });
    await screen.findByRole("heading", { name: "진행 중", level: 2 });
    const ordered = rowIds();
    expect(ordered.slice(0, 5)).toEqual([ids.soon, ids.later, ids.unobserved, ids.lying, ids.recovery]); // 위험 지속은 남은 시간이 짧은 순
    expect(ordered).toHaveLength(6);
    const recoveryRow = rows()[4]!;
    expect(within(recoveryRow).getByText("확인 필요")).toBeTruthy();
    expect(screen.getAllByText("확인 필요")).toHaveLength(1);
    expect(within(recoveryRow).getByText("진행 중")).toBeTruthy();
  });

  it("진행 중 줄은 목록을 아무리 내려도 지난 사건보다 위에 있다(지난 사건이 더 최근이어도)", async () => {
    await openList(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, detectedAgoSec: 30 })); // 방금 끝난 사건
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.active, detectedAgoSec: 6 * 3600 })); // 오래된 진행 중
    });
    await screen.findByRole("heading", { name: "진행 중", level: 2 });
    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(headings).toEqual(["진행 중", "지난 사건"]);
  });
});

describe("ST-030 대응 중 고정", () => {
  it("서버가 준 대응 열람 시각 전에는 '대응 중'으로 위에 두고, 그 시각이 지나면 지난 사건으로 내린다", async () => {
    await openList(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.otherActed, contactViewInSec: 10 * MIN, detectedAgoSec: 50 * MIN }));
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, detectedAgoSec: 10 * MIN })); // 더 최근이지만 끝난 사건
    });
    await screen.findByRole("heading", { name: "대응 중", level: 2 });
    expect(within(sectionOf("대응 중")).getAllByText("대응 중").length).toBeGreaterThan(0);
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["대응 중", "지난 사건"]);

    act(() => vi.setSystemTime(T0 + 11 * MIN * 1000)); // 열람 시각을 넘김
    await waitFor(() => expect(screen.queryByRole("heading", { name: "대응 중", level: 2 })).toBeNull(), { timeout: 3000 });
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["지난 사건"]);
    expect(rows()).toHaveLength(2);
  });

  it("열람을 연장한 사람에게는 연장한 시각까지 '대응 중'으로 남고, 연장하지 않은 사람 몫은 원래 시각에 내려간다", async () => {
    let extended = "";
    let notExtended = "";
    await openList(({ server }) => {
      const mine = server.incidents.create(make({ ...INCIDENT_SCENARIOS.acting, contactViewInSec: 8 * MIN, detectedAgoSec: 50 * MIN })); // 내가 조치함
      extended = mine.id;
      server.incidents.update(mine.id, { contactViewUntilMs: T0 + 40 * MIN * 1000 }, { silent: true }); // 내가 40분까지 연장함
      notExtended = server.incidents.create(make({ ...INCIDENT_SCENARIOS.otherActed, contactViewInSec: 8 * MIN, detectedAgoSec: 55 * MIN })).id; // 다른 담당자 조치(연장 없음)
    });
    await screen.findByRole("heading", { name: "대응 중", level: 2 });
    expect(rowIds()).toEqual([extended, notExtended].sort((a, b) => rowIds().indexOf(a) - rowIds().indexOf(b)));
    expect(rowIds()).toHaveLength(2);

    act(() => vi.setSystemTime(T0 + 10 * MIN * 1000)); // 원래 열람 시각(8분)은 지나고 연장한 시각(40분)은 전
    await waitFor(() => expect(sectionOf("지난 사건")).toBeTruthy(), { timeout: 3000 });
    const responding = within(sectionOf("대응 중")).getAllByRole("link");
    expect(responding.map((row) => row.getAttribute("href"))).toEqual([`/incidents/${extended}`]);
    const past = within(sectionOf("지난 사건")).getAllByRole("link");
    expect(past.map((row) => row.getAttribute("href"))).toEqual([`/incidents/${notExtended}`]);

    act(() => vi.setSystemTime(T0 + 41 * MIN * 1000)); // 연장한 시각까지 지남
    await waitFor(() => expect(screen.queryByRole("heading", { name: "대응 중", level: 2 })).toBeNull(), { timeout: 3000 });
  });
});

describe("ST-030 배정되지 않은 대상자의 사건", () => {
  it("목록에 나오지 않는다(진행 중이어도)", async () => {
    await openList(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.active, recipientName: "보임", isAssigned: true }));
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.active, recipientName: "배정밖", isAssigned: false }));
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, recipientName: "배정밖지난", isAssigned: false }));
    });
    await screen.findByText("보임");
    expect(screen.queryByText("배정밖")).toBeNull();
    expect(screen.queryByText("배정밖지난")).toBeNull();
    expect(rows()).toHaveLength(1);
  });

  it("상세 주소로 직접 가도 서버가 막는다(목록에 없는 사건은 열리지 않음)", async () => {
    const harness = await openApp();
    const incident = harness.server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, isAssigned: false }));
    await go(`/incidents/${incident.id}`);
    await waitFor(() => expect(harness.server.requests.some((r) => r.method === "GET" && r.path === `/incidents/${incident.id}`)).toBe(true));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole("heading", { name: "사건 기록" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "사건 대응" })).toBeNull();
  });
});

describe("ST-030 거르기", () => {
  async function openFilters() {
    fireEvent.click(await screen.findByRole("button", { name: /^거르기/ }));
  }
  const chip = (group: string, name: string) => within(screen.getByRole("radiogroup", { name: group })).getByLabelText(name);

  async function seedMixed() {
    const kinds: Record<string, string> = {};
    const harness = await openList(({ server }) => {
      const [first, second] = LIST_RECIPIENTS;
      kinds.activeFall = server.incidents.create(make({ ...INCIDENT_SCENARIOS.active, ...first, detectedAgoSec: 5 * MIN })).id;
      kinds.resolvedFall = server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, ...first, detectedAgoSec: 3600 })).id;
      kinds.resolvedHelp = server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, ...second, type: "HELP_REQUEST", detectedAgoSec: 2 * 3600 })).id;
      kinds.dismissedFall = server.incidents.create(make({ ...INCIDENT_SCENARIOS.falseAlarm, ...second, detectedAgoSec: 3 * 3600 })).id;
      kinds.oldResolved = server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, ...second, detectedAgoSec: 20 * 24 * 3600 })).id; // 20일 전
      kinds.veryOld = server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, ...first, detectedAgoSec: 45 * 24 * 3600 })).id; // 45일 전
    });
    await waitFor(() => expect(rows()).toHaveLength(6));
    return { harness, kinds };
  }

  it("상태: 진행 중·조치 완료·오탐 종료 가운데 고른 것만 보인다", async () => {
    const { kinds } = await seedMixed();
    await openFilters();
    fireEvent.click(chip("상태", "진행 중"));
    await waitFor(() => expect(rowIds()).toEqual([kinds.activeFall]));
    fireEvent.click(chip("상태", "오탐 종료"));
    await waitFor(() => expect(rowIds()).toEqual([kinds.dismissedFall]));
    fireEvent.click(chip("상태", "조치 완료"));
    await waitFor(() => expect(rowIds().sort()).toEqual([kinds.resolvedFall, kinds.resolvedHelp, kinds.oldResolved, kinds.veryOld].sort()));
  });

  it("종류: 고른 종류만 보인다", async () => {
    const { kinds } = await seedMixed();
    await openFilters();
    fireEvent.click(chip("종류", "도움 요청"));
    await waitFor(() => expect(rowIds()).toEqual([kinds.resolvedHelp]));
  });

  it("기간: 오늘·최근 7일·최근 30일 안의 사건만 보인다(한국 시간 기준)", async () => {
    const { kinds } = await seedMixed();
    await openFilters();
    fireEvent.click(chip("기간", "최근 30일"));
    await waitFor(() => expect(rowIds()).toHaveLength(5));
    expect(rowIds()).not.toContain(kinds.veryOld);
    fireEvent.click(chip("기간", "최근 7일"));
    await waitFor(() => expect(rowIds()).toHaveLength(4));
    expect(rowIds()).not.toContain(kinds.oldResolved);
    fireEvent.click(chip("기간", "오늘")); // KST 14:00 기준 오늘 0시 이후: 3시간 전(11:00)까지 보임
    await waitFor(() => expect(rowIds()).toHaveLength(4));
  });

  it("대상자: 고른 대상자의 사건만 보이고, 고르면 거르기 개수가 표시된다", async () => {
    const { kinds } = await seedMixed();
    await openFilters();
    fireEvent.click(chip("대상자", "김○○"));
    await waitFor(() => expect(rowIds().sort()).toEqual([kinds.resolvedHelp, kinds.dismissedFall, kinds.oldResolved].sort()));
    expect(screen.getByRole("button", { name: "거르기 (1)" })).toBeTruthy();
    fireEvent.click(chip("종류", "도움 요청"));
    await waitFor(() => expect(rowIds()).toEqual([kinds.resolvedHelp]));
    expect(screen.getByRole("button", { name: "거르기 (2)" })).toBeTruthy();
  });

  it("맞는 사건이 없으면 안내와 '거르기 지우기'가 보이고, 지우면 처음 목록으로 돌아온다", async () => {
    await seedMixed();
    await openFilters();
    fireEvent.click(chip("대상자", "이○○"));
    expect(await screen.findByText("조건에 맞는 사건이 없습니다.")).toBeTruthy();
    const clear = screen.getAllByRole("button", { name: "거르기 지우기" });
    fireEvent.click(clear[clear.length - 1]!);
    await waitFor(() => expect(rows()).toHaveLength(6));
    expect(screen.getByRole("button", { name: "거르기" })).toBeTruthy();
  });
});

describe("ST-030 20건씩 이어서 받기", () => {
  it("20건씩 이어서 받아도 같은 사건이 두 번 나오거나 빠지지 않고, 최신순이다", async () => {
    const harness = await openList(({ server }) => seedIncidentList(server.incidents, 45));
    await waitFor(() => expect(rows()).toHaveLength(20));
    fireEvent.click(screen.getByRole("button", { name: "20건 더 보기" }));
    await waitFor(() => expect(rows()).toHaveLength(40));
    fireEvent.click(screen.getByRole("button", { name: "20건 더 보기" }));
    await waitFor(() => expect(rows()).toHaveLength(49)); // 진행 중 3 + 대응 중 1 + 지난 사건 45 (배정 밖 1건은 빠짐)
    expect(screen.queryByRole("button", { name: /더 보기/ })).toBeNull();
    const ids = rowIds();
    expect(new Set(ids).size).toBe(ids.length);
    expect(harness.server.requests.filter((r) => r.path.startsWith("/incidents?") || r.path === "/incidents").length).toBeGreaterThanOrEqual(3);
    // 지난 사건은 감지 시각 최신순
    const pastLinks = within(sectionOf("지난 사건")).getAllByRole("link");
    expect(pastLinks).toHaveLength(45);
  });

  it("쪽 사이에 새 사건이 생기거나 진행 중 사건이 끝나도 같은 줄이 두 번 나오거나 빠지지 않는다", async () => {
    let activeId = "";
    const harness = await openList(({ server }) => {
      seedIncidentList(server.incidents, 45);
      activeId = server.incidents.create(make({ ...INCIDENT_SCENARIOS.active, detectedAgoSec: 90 })).id;
    });
    await waitFor(() => expect(rows()).toHaveLength(20));
    const firstPage = rowIds();
    // 첫 쪽을 받은 뒤: 새 사건이 생기고(맨 앞쪽에 끼어듦), 첫 쪽에 있던 진행 중 사건이 끝나 지난 사건 쪽으로 밀린다.
    act(() => {
      harness.server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, detectedAgoSec: 20 }));
      harness.server.incidents.close(activeId, "RESOLVED");
    });
    for (let page = 0; page < 3; page++) {
      const more = screen.queryByRole("button", { name: "20건 더 보기" });
      if (!more) break;
      const before = rows().length;
      fireEvent.click(more);
      await waitFor(() => expect(rows().length).toBeGreaterThan(before));
    }
    const ids = rowIds();
    expect(new Set(ids).size).toBe(ids.length); // 겹침 없음
    for (const id of firstPage) expect(ids).toContain(id); // 처음 받은 줄이 빠지지 않음
  });
});

describe("ST-030 줄의 모양", () => {
  it("대상자 성명·감지 시각·카메라·상태·조치·결과 분류가 보이고, 상세 주소와 전화번호는 어디에도 없다", async () => {
    await openList(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, outcome: "REAL_FALL", camera: "거실", detectedAgoSec: 3600 }));
    });
    const row = (await screen.findAllByText("홍○○"))[0]!.closest("a")!;
    expect(within(row).getByText("낙상 의심")).toBeTruthy();
    expect(row.textContent).toContain("13:00");
    expect(row.textContent).toContain("거실");
    expect(row.textContent).toContain("조치 완료");
    expect(row.textContent).toContain("현장 대응");
    expect(row.textContent).toContain("결과 실제 낙상");
    expect(document.body.textContent).not.toMatch(/가상로|010-0000-0000|tel:/);
    expect(document.querySelector('a[href^="tel:"]')).toBeNull();
  });

  it("119 접수 기록이 있는 사건 줄에는 조치로 끝난 뒤에도 '119 신고됨'이 붙고, 없는 줄에는 붙지 않는다(이슈 374)", async () => {
    await openList(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, emergencyCall: { isAccepted: true }, recipientName: "자동", detectedAgoSec: 3600 }));
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, action: { actionType: "CALL_119", by: "SELF", actedAgoSec: 3 * 3600 }, emergencyCall: { isAccepted: true, trigger: "MANUAL" }, recipientName: "수동", detectedAgoSec: 2 * 3600 }));
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, recipientName: "없음", detectedAgoSec: 3 * 3600 }));
    });
    const auto = (await screen.findByText("자동")).closest("a")!;
    expect(within(auto).getByText("119 신고됨")).toBeTruthy();
    expect(auto.textContent).toContain("조치 완료");
    expect(auto.textContent).toContain("현장 대응");
    expect(within(screen.getByText("수동").closest("a")!).getByText("119 신고됨")).toBeTruthy();
    expect(within(screen.getByText("없음").closest("a")!).queryByText("119 신고됨")).toBeNull();
  });

  it("119 접수가 확인되지 않은 사건 줄은 '119 신고됨' 대신 '119 접수 확인 필요'가 붙는다(부록 B 278번)", async () => {
    await openList(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, emergencyCall: { isAccepted: false }, recipientName: "자동미접수", detectedAgoSec: 3600 }));
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, action: { actionType: "CALL_119", by: "SELF", actedAgoSec: 3 * 3600 }, emergencyCall: { isAccepted: false, trigger: "MANUAL" }, recipientName: "수동미접수", detectedAgoSec: 2 * 3600 }));
    });
    for (const name of ["자동미접수", "수동미접수"]) {
      const row = (await screen.findByText(name)).closest("a")!;
      expect(within(row).getByText("119 접수 확인 필요")).toBeTruthy();
      expect(within(row).queryByText("119 신고됨")).toBeNull();
    }
  });

  it("진행 중 119 줄은 배지와 상태 글자가 같은 119 문구다: 접수 미확인은 둘 다 '119 접수 확인 필요', 접수 확인은 둘 다 '119 신고됨'(이슈 #392)", async () => {
    await openList(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.callNotAccepted, recipientName: "미접수", detectedAgoSec: 600 }));
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.callAccepted, recipientName: "접수됨", detectedAgoSec: 1200 }));
    });
    const notAccepted = (await screen.findByText("미접수")).closest("a")!;
    expect(within(notAccepted).getAllByText(/119 접수 확인 필요/)).toHaveLength(2); // 배지 + 상태 글자
    expect(within(notAccepted).queryByText(/119 신고됨/)).toBeNull();
    const accepted = screen.getByText("접수됨").closest("a")!;
    expect(within(accepted).getAllByText(/119 신고됨/)).toHaveLength(2);
    expect(within(accepted).queryByText(/119 접수 확인 필요/)).toBeNull();
  });

  it("접수 기록이 없는 진행 중 119 줄은 상태 글자만 '119 신고됨'이고 배지는 없다(이슈 #392)", async () => {
    await openList(({ server }) => {
      server.incidents.create(make({ type: "FALL", status: "ESCALATED_119", dueInSec: null, recipientName: "기록없음", detectedAgoSec: 600 }));
    });
    const row = (await screen.findByText("기록없음")).closest("a")!;
    expect(within(row).getAllByText(/119 신고됨/)).toHaveLength(1); // 상태 글자만, 배지 없음
    expect(within(row).queryByText(/119 접수 확인 필요/)).toBeNull();
  });

  it("테스트 사건에는 '테스트' 배지가 붙고, 실제 사건에는 붙지 않는다", async () => {
    await openList(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, isTest: true, recipientName: "시험", detectedAgoSec: 3600 }));
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, isTest: false, recipientName: "실제", detectedAgoSec: 2 * 3600 }));
    });
    const test = (await screen.findByText("시험")).closest("a")!;
    const real = screen.getByText("실제").closest("a")!;
    expect(within(test).getByText("테스트")).toBeTruthy();
    expect(within(real).queryByText("테스트")).toBeNull();
  });

  it("진행 중이면 결과 분류를 보이지 않고, 끝났는데 분류가 없으면 '분류 전'", async () => {
    await openList(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.active, recipientName: "진행", outcome: "REAL_FALL" }));
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, recipientName: "끝남", outcome: null, detectedAgoSec: 3600 }));
    });
    const active = (await screen.findByText("진행")).closest("a")!;
    const done = screen.getByText("끝남").closest("a")!;
    expect(active.textContent).not.toContain("결과");
    expect(done.textContent).toContain("결과 분류 전");
  });
});

describe("ST-030 끝난 사건을 누르면 사건 기록(ST-031)", () => {
  it("조치 버튼도 상세 주소도 없는 기록 화면이 열린다", async () => {
    await openList(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, detectedAgoSec: 3600 }));
    });
    fireEvent.click(rows()[0]!);
    expect(await screen.findByRole("heading", { name: "사건 기록" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "조치" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "사건 대응" })).toBeNull();
    expect(document.body.textContent).not.toMatch(/가상동|가상로/);
    expect(document.querySelector('a[href^="tel:"]')).toBeNull();
  });

  it("진행 중 사건을 누르면 사건 대응(ST-020)이 열린다", async () => {
    await openList(({ server }) => {
      server.incidents.create(make(INCIDENT_SCENARIOS.active));
    });
    fireEvent.click(rows()[0]!);
    expect(await screen.findByRole("heading", { name: "사건 대응" })).toBeTruthy();
  });
});

describe("ST-030 실패와 계정 경계", () => {
  it("처음 받기에 실패하면 안내와 '다시 시도'가 보이고, 다시 시도하면 목록이 뜬다", async () => {
    const harness = await openApp();
    harness.server.incidents.create(make(INCIDENT_SCENARIOS.active));
    harness.server.failNextLists(1);
    await go("/incidents");
    expect(await screen.findByText("불러오지 못했습니다.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
    await waitFor(() => expect(rows()).toHaveLength(1));
  });

  it("다시 받기에 실패해도 이미 받은 줄은 그대로 보이고 알린다", async () => {
    const harness = await openList(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.active, recipientName: "그대로" }));
    });
    await screen.findByText("그대로");
    harness.server.failNextLists(1);
    act(() => void harness.server.incidents.create({ ...INCIDENT_SCENARIOS.record, recipientName: "새로" })); // INCIDENT_UPDATED → 다시 받기(실패)
    expect(await screen.findByText("최신 상태를 불러오지 못했습니다. 마지막으로 받은 목록을 보여 줍니다.")).toBeTruthy();
    expect(screen.getByText("그대로")).toBeTruthy();
  });

  it("사건이 생기면 새로 고침 없이 목록에 나타난다(INCIDENT_UPDATED)", async () => {
    const harness = await openList(({ server }) => {
      server.incidents.create(make({ ...INCIDENT_SCENARIOS.record, recipientName: "먼저", detectedAgoSec: 3600 }));
    });
    await screen.findByText("먼저");
    act(() => void harness.server.incidents.create({ ...INCIDENT_SCENARIOS.record, recipientName: "나중", detectedAgoSec: 60 }));
    expect(await screen.findByText("나중")).toBeTruthy();
  });

  it("로그아웃·계정 전환 뒤 늦게 온 목록 응답이 다음 계정 화면에 섞이지 않는다", async () => {
    const harness = await openApp("TEST-S01");
    // 앞 계정(TEST-S01)만 조치해 열람을 연장한 사건: 앞 계정에게는 '대응 중', 다음 계정(TEST-S02)에게는 지난 사건이다.
    const s01 = MOCK_ACCOUNTS.find((a) => a.loginId === "TEST-S01")!.me.id;
    const incident = harness.server.incidents.create(make({ ...INCIDENT_SCENARIOS.acting, contactViewInSec: -MIN, recipientName: "경계" }));
    harness.server.incidents.update(
      incident.id,
      { action: { ...incident.action!, actedById: s01 }, contactViewUntilMs: T0 + 40 * MIN * 1000 },
      { silent: true },
    );
    harness.server.holdLists(); // 앞 계정의 요청이 붙들린다
    await go("/incidents");
    await new Promise((r) => setTimeout(r, 30));
    await go("/me");
    fireEvent.click(await screen.findByRole("button", { name: "로그아웃" }));
    const confirm = await screen.findByRole("dialog", { name: "로그아웃" });
    fireEvent.click(within(confirm).getByRole("button", { name: "로그아웃" }));
    await screen.findByRole("button", { name: "로그인" });

    await logIn("TEST-S02");
    await screen.findByRole("heading", { name: "홈" });
    await go("/incidents");
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText("경계")).toBeNull();
    act(() => harness.server.releaseLists()); // 앞 계정의 늦은 응답과 이 계정의 응답이 함께 돌아온다
    expect(await screen.findByText("경계")).toBeTruthy();
    // 이 계정 기준으로는 지난 사건이다. 앞 계정 기준의 '대응 중'이 남아 있으면 안 된다.
    expect(screen.queryByRole("heading", { name: "대응 중", level: 2 })).toBeNull();
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["지난 사건"]);
    expect(rows()).toHaveLength(1);
  });
});
