// 이슈 #137 완료 조건 가운데 `AD-060` 사건 모니터 부분을 화면 흐름으로 확인합니다.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { incident, incidentId, SECRET_ADDRESS } from "../../testing/fake/incidentHistory";
import { gets, openHistory } from "../../testing/fake/openHistory";

afterEach(cleanup);

const table = () => screen.getByRole("table", { name: "사건 목록" });

describe("AD-060 사건 모니터 — 목록", () => {
  it("메뉴 '사건 모니터'로 열리고 사건 번호·대상자·종류·상태·다음 동작을 보인다", async () => {
    const { server } = openHistory("/", {
      incidents: [incident(1), incident(2, { status: "ESCALATED_119", isTest: true, chain: { step: 2, timer: null, dueAt: null }, emergencyCall: { trigger: "NO_RESPONSE", isAccepted: true } })],
    });
    const nav = await screen.findByRole("navigation", { name: "관리자 메뉴" });
    fireEvent.click(within(nav).getByRole("link", { name: "사건 모니터" }));
    expect(await screen.findByRole("heading", { name: "사건 모니터", level: 1 })).toBeTruthy();
    const first = (await screen.findByRole("rowheader", { name: "INC-20261208-0001" })).closest("tr")!;
    expect(within(first).getByText("가상대상자01")).toBeTruthy();
    expect(within(first).getByText("낙상")).toBeTruthy();
    expect(within(first).getByText("1차 알림 중")).toBeTruthy();
    expect(first.textContent).toContain("1차 · 확인");
    expect(within(first).getByText("조치 전")).toBeTruthy();
    const second = screen.getByRole("rowheader", { name: /INC-20261208-0002/ }).closest("tr")!;
    expect(within(second).getByText("테스트")).toBeTruthy();
    expect(within(second).getByText("119(모의) 전환")).toBeTruthy();
    expect(second.textContent).toContain("119 무응답");
    expect(gets(server, "/incidents?")).toEqual(["/incidents?limit=20"]);
  });

  it("끝난 사건(조치 완료)은 서버가 타이머를 남겨도 다음 동작과 마감을 보이지 않는다 (이슈 1039)", async () => {
    openHistory("/incidents", { incidents: [incident(1), incident(2, { status: "RESOLVED" })] });
    const open = (await screen.findByRole("rowheader", { name: "INC-20261208-0001" })).closest("tr")!;
    expect(open.textContent).toContain("마감");
    const ended = screen.getByRole("rowheader", { name: /INC-20261208-0002/ }).closest("tr")!;
    expect(ended.textContent).not.toContain("마감");
    expect(ended.textContent).not.toContain("확인");
  });

  it("새 사건으로 이어져 끝난 사건은 상태를 '새 사건으로 이어짐'으로 보이고 조치 칸을 비운다 (이슈 1065)", async () => {
    openHistory("/incidents", {
      incidents: [incident(1, { status: "RESOLVED", closeMethod: "NEW_INCIDENT", chain: { step: null, timer: null, dueAt: null } }), incident(2, { status: "RESOLVED", closeMethod: "VISIT", action: { actionType: "ON_SITE", actedAt: "2026-12-08T05:40:00Z" } })],
    });
    const continued = (await screen.findByRole("rowheader", { name: "INC-20261208-0001" })).closest("tr")!;
    expect(within(continued).getByText("새 사건으로 이어짐")).toBeTruthy();
    expect(continued.textContent).not.toContain("조치 완료");
    expect(continued.textContent).not.toContain("조치 전");
    expect(within(continued).getAllByRole("cell")[5]!.textContent).toBe("");
    const resolved = screen.getByRole("rowheader", { name: "INC-20261208-0002" }).closest("tr")!;
    expect(within(resolved).getByText("조치 완료")).toBeTruthy();
    expect(within(resolved).getByText("현장 대응")).toBeTruthy();
  });

  it("서버가 mockFall을 준 사건에만 '모의 낙상' 배지와 각본을 보인다 (이슈 1065)", async () => {
    openHistory("/incidents", {
      incidents: [
        incident(1, { isTest: true, mockFall: { scenario: "LYING", requestedBy: "00000000-0000-4000-8000-00000000a001" } }),
        incident(2, { isTest: true, mockFall: null }),
        incident(3, { isTest: true }),
      ],
    });
    const mock = (await screen.findByRole("rowheader", { name: /INC-20261208-0001/ })).closest("tr")!;
    expect(within(mock).getByText("모의 낙상 · 누움 계속")).toBeTruthy();
    expect(within(mock).getByText("테스트")).toBeTruthy();
    for (const n of [2, 3]) {
      const plain = screen.getByRole("rowheader", { name: new RegExp(`INC-20261208-000${n}`) }).closest("tr")!;
      expect(within(plain).getByText("테스트")).toBeTruthy();
      expect(plain.textContent).not.toContain("모의 낙상");
    }
  });

  it("조회만 한다: 조치·종결 버튼과 상세 주소·전화번호가 없다", async () => {
    openHistory("/incidents");
    await screen.findByRole("rowheader", { name: "INC-20261208-0001" });
    expect(within(table()).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["감지 시각", "사건", "대상자", "종류", "상태", "단계·다음 동작", "조치", "타임라인"]);
    expect(within(table()).getAllByRole("button").map((b) => b.textContent)).toEqual(["타임라인"]);
    for (const name of [/오탐/, /현장 대응/, /119 신고/, /종결/, /종료하기/]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(document.body.textContent).not.toContain(SECRET_ADDRESS);
    expect(screen.queryByText(/전화/)).toBeNull();
    expect(screen.queryByText(/주소/)).toBeNull();
  });

  it("필터(상태·종류·테스트·다음 동작)를 쿼리로 보낸다", async () => {
    const { server } = openHistory("/incidents", { incidents: [incident(1), incident(2, { isTest: true, status: "RESOLVED", chain: { step: null, timer: null, dueAt: null } })] });
    await screen.findByRole("rowheader", { name: /INC-20261208-0002/ });
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "테스트 사건" })).getByRole("radio", { name: "제외" }));
    await waitFor(() => expect(screen.queryByRole("rowheader", { name: /INC-20261208-0002/ })).toBeNull());
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "상태" })).getByRole("radio", { name: "1차 알림 중" }));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "종류" })).getByRole("radio", { name: "낙상" }));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "다음 동작" })).getByRole("radio", { name: "확인" }));
    await waitFor(() => expect(gets(server, "/incidents?").at(-1)).toBe("/incidents?status=NOTIFYING_1ST&type=FALL&nextPhase=READ&isTest=false&limit=20"));
    expect(await screen.findByRole("rowheader", { name: "INC-20261208-0001" })).toBeTruthy();
  });

  it("조건에 맞는 사건이 없으면 안내를 보이고, 길면 '더 보기'로 다음 쪽을 받는다", async () => {
    const { server } = openHistory("/incidents", { incidents: [incident(1), incident(2)], pageSize: 1 });
    await screen.findByRole("rowheader", { name: "INC-20261208-0001" });
    fireEvent.click(screen.getByRole("button", { name: "더 보기" }));
    expect(await screen.findByRole("rowheader", { name: "INC-20261208-0002" })).toBeTruthy();
    expect(gets(server, "/incidents?").at(-1)).toBe(`/incidents?limit=20&cursor=${incidentId(1)}`);
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "종류" })).getByRole("radio", { name: "도움 요청" }));
    expect(await screen.findByText("조건에 맞는 사건이 없습니다.")).toBeTruthy();
  });
});

describe("AD-060 사건 모니터 — 체인 타임라인", () => {
  const timeline = [
    { at: "2026-12-08T05:32:41Z", kind: "DETECTED" as const, source: "AUTO" as const, detail: { type: "FALL" } },
    { at: "2026-12-08T05:32:42Z", kind: "PUSH_SENT" as const, source: "AUTO" as const, detail: { step: 1, receiverRole: "CARE_WORKER" } },
    { at: "2026-12-08T05:32:44Z", kind: "PUSH_DELIVERED" as const, source: "AUTO" as const, detail: { step: 1 } },
    { at: "2026-12-08T05:33:41Z", kind: "STEP_CHANGED" as const, source: "AUTO" as const, detail: { fromStep: 1, toStep: 2, reason: "READ_TIMEOUT" } },
    { at: "2026-12-08T05:35:41Z", kind: "ESCALATED_119" as const, source: "AUTO" as const, detail: { trigger: "NO_RESPONSE" } },
    { at: "2026-12-08T05:40:00Z", kind: "ACTION" as const, source: "INPUT" as const, detail: { actionType: "ON_SITE", closeMethod: "VISIT" } },
  ];

  it("줄의 '타임라인'으로 열면 서버가 준 시각을 초까지 그 순서대로 보인다 (완료 조건 3)", async () => {
    const { server } = openHistory("/incidents", { timelines: { [incidentId(1)]: timeline } });
    fireEvent.click(await screen.findByRole("button", { name: "INC-20261208-0001 타임라인" }));
    const dialog = await screen.findByRole("dialog", { name: "체인 타임라인 · INC-20261208-0001" });
    const list = await within(dialog).findByRole("list", { name: "체인 타임라인" });
    const rows = within(list).getAllByRole("listitem");
    // 서버 시각(UTC) → 한국 시간 초 단위. 05:32:41Z = 14:32:41
    expect(rows.map((row) => row.querySelector("time")!.textContent)).toEqual([
      "12월 8일 14:32:41",
      "12월 8일 14:32:42",
      "12월 8일 14:32:44",
      "12월 8일 14:33:41",
      "12월 8일 14:35:41",
      "12월 8일 14:40:00",
    ]);
    expect(rows.map((row) => row.querySelector("time")!.getAttribute("datetime"))).toEqual(timeline.map((entry) => entry.at));
    expect(rows[0]!.textContent).toContain("낙상 감지");
    expect(rows[1]!.textContent).toContain("1차 담당자 알림 발송");
    expect(rows[2]!.textContent).toContain("1차 담당자 알림 도착");
    expect(rows[3]!.textContent).toContain("1차 → 2차");
    expect(rows[3]!.textContent).toContain("사유 코드: READ_TIMEOUT");
    expect(rows[4]!.textContent).toContain("사유: 무응답");
    expect(rows[5]!.textContent).toContain("조치: 현장 대응");
    expect(rows[5]!.textContent).toContain("종료 수단: 방문");
    expect(gets(server, `/incidents/${incidentId(1)}/timeline`)).toHaveLength(1);
    // 창에도 조치·메모 버튼은 없습니다.
    expect(within(dialog).getAllByRole("button").map((b) => b.textContent).filter((t) => t !== "" && t !== "닫기" && t !== "새로 고침")).toEqual([]);
  });

  it("새로 고침 응답을 기다리다 닫고 다른 사건을 열면, 늦게 온 앞 사건의 응답이 새 창을 덮지 않는다", async () => {
    let release!: () => void;
    const until = new Promise<void>((resolve) => (release = resolve));
    const other = [{ at: "2026-12-08T06:00:00Z", kind: "DETECTED" as const, source: "AUTO" as const, detail: { type: "HELP_REQUEST" } }];
    const { server } = openHistory("/incidents", {
      incidents: [incident(1), incident(2, { type: "HELP_REQUEST" })],
      timelines: { [incidentId(1)]: timeline, [incidentId(2)]: other },
      // 사건 1의 두 번째 요청(새로 고침)만 붙잡습니다.
      holdTimeline: { [incidentId(1)]: { from: 2, until } },
    });
    fireEvent.click(await screen.findByRole("button", { name: "INC-20261208-0001 타임라인" }));
    const first = await screen.findByRole("dialog", { name: "체인 타임라인 · INC-20261208-0001" });
    await within(first).findByText("낙상 감지");
    fireEvent.click(within(first).getByRole("button", { name: "새로 고침" }));
    await waitFor(() => expect(gets(server, `/incidents/${incidentId(1)}/timeline`)).toHaveLength(2));
    fireEvent.click(within(first).getAllByRole("button", { name: "닫기" }).at(-1)!);
    fireEvent.click(await screen.findByRole("button", { name: "INC-20261208-0002 타임라인" }));
    const second = await screen.findByRole("dialog", { name: "체인 타임라인 · INC-20261208-0002" });
    await within(second).findByText("도움 요청 감지");
    await act(async () => {
      release();
      await until;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const rows = within(within(second).getByRole("list", { name: "체인 타임라인" })).getAllByRole("listitem");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("도움 요청 감지");
    expect(within(second).queryByText("낙상 감지")).toBeNull();
  });

  it("주소의 ?incidentId=로 바로 열리고, 없는 사건이면 안내를 보인다", async () => {
    openHistory(`/incidents?incidentId=${incidentId(1)}`, { timelines: { [incidentId(1)]: timeline } });
    const dialog = await screen.findByRole("dialog", { name: /체인 타임라인/ });
    expect(await within(dialog).findByText("낙상 감지")).toBeTruthy();
    cleanup();
    openHistory(`/incidents?incidentId=${incidentId(7)}`);
    expect(await within(await screen.findByRole("dialog", { name: /체인 타임라인/ })).findByText("없는 사건입니다.")).toBeTruthy();
  });
});
