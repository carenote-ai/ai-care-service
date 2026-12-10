// 이슈 #137 완료 조건 가운데 `AD-061` 모의 119 접수 부분을 화면 흐름으로 확인합니다.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { call, callId, incidentId, SECRET_ADDRESS } from "../../testing/fake/incidentHistory";
import { gets, openHistory } from "../../testing/fake/openHistory";
import { MOCK119_REFRESH_MS } from "./Mock119";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const table = () => screen.getByRole("table", { name: "모의 119 접수 내역" });
const rowOf = (displayNo: string) => screen.getByRole("rowheader", { name: new RegExp(displayNo) }).closest("tr")!;

describe("AD-061 모의 119 접수 — 목록", () => {
  it("119(모의)로 전환된 사건이 사유·접수 결과와 함께 보인다 (완료 조건 1)", async () => {
    const { server } = openHistory("/", {
      calls: [call(1), call(2, { trigger: "PUSH_FAILED", result: "FAILED", failReason: "WEBHOOK_TIMEOUT", acceptNo: null, acceptedAt: null, retryCount: 2 }), call(3, { trigger: "MANUAL", result: "PENDING", acceptNo: null })],
    });
    fireEvent.click(within(await screen.findByRole("navigation", { name: "관리자 메뉴" })).getByRole("link", { name: "모의 119" }));
    expect(await screen.findByRole("heading", { name: "모의 119 접수", level: 1 })).toBeTruthy();
    await screen.findByRole("rowheader", { name: /INC-20261208-0001/ });
    expect(within(table()).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["접수 시각", "사건", "사유", "접수 결과", "정상 회복 알림", "신고 내용"]);
    const first = rowOf("INC-20261208-0001");
    expect(first.textContent).toContain("12월 8일 14:31:41");
    expect(within(first).getByText("무응답")).toBeTruthy();
    expect(within(first).getByText("접수됨")).toBeTruthy();
    expect(first.textContent).toContain("접수 번호 MOCK-1");
    const second = rowOf("INC-20261208-0002");
    expect(within(second).getByText("발송 실패")).toBeTruthy();
    expect(within(second).getByText("접수 실패")).toBeTruthy();
    expect(second.textContent).toContain("WEBHOOK_TIMEOUT");
    expect(second.textContent).toContain("재전송 2회");
    expect(within(rowOf("INC-20261208-0003")).getByText("담당자 요청")).toBeTruthy();
    expect(within(rowOf("INC-20261208-0003")).getByText("접수 대기")).toBeTruthy();
    // 최신순
    expect(within(table()).getAllByRole("rowheader").map((h) => h.textContent!.slice(0, 17))).toEqual(["INC-20261208-0003", "INC-20261208-0002", "INC-20261208-0001"]);
    expect(gets(server, "/emergency-calls")).toEqual(["/emergency-calls?limit=20"]);
  });

  it("119로 넘어간 뒤 회복된 사건은 '정상 회복 알림'과 그 시각이 보인다 (완료 조건 5)", async () => {
    openHistory("/mock-119", { calls: [call(1, { recoveryNotifiedAt: "2026-12-08T05:39:07Z" }), call(2)] });
    await screen.findByRole("rowheader", { name: /INC-20261208-0001/ });
    const recovered = rowOf("INC-20261208-0001");
    expect(within(recovered).getByText("정상 회복 알림")).toBeTruthy();
    expect(within(recovered).getByText("12월 8일 14:39:07")).toBeTruthy();
    expect(within(rowOf("INC-20261208-0002")).queryByText("정상 회복 알림")).toBeNull();
  });

  it("접수 내역이 없으면 안내를 보인다", async () => {
    openHistory("/mock-119", { calls: [] });
    expect(await screen.findByText("모의 119 접수 내역이 없습니다.")).toBeTruthy();
  });

  it("?incidentId=로 열면 그 사건의 접수만 요청하고, '전체 보기'로 푼다", async () => {
    const { server } = openHistory(`/mock-119?incidentId=${incidentId(2)}`, { calls: [call(1), call(2)] });
    await screen.findByRole("rowheader", { name: /INC-20261208-0002/ });
    expect(screen.queryByRole("rowheader", { name: /INC-20261208-0001/ })).toBeNull();
    expect(gets(server, "/emergency-calls")).toEqual([`/emergency-calls?incidentId=${incidentId(2)}&limit=20`]);
    fireEvent.click(screen.getByRole("button", { name: "전체 보기" }));
    expect(await screen.findByRole("rowheader", { name: /INC-20261208-0001/ })).toBeTruthy();
  });
});

describe("AD-061 모의 119 접수 — 신고 내용", () => {
  it("목록에는 상세 주소가 없고, '신고 내용'을 눌러야 받아 보이며 조회마다 서버에 기록된다", async () => {
    const { server, state } = openHistory("/mock-119");
    await screen.findByRole("rowheader", { name: /INC-20261208-0001/ });
    expect(document.body.textContent).not.toContain(SECRET_ADDRESS);
    expect(gets(server, `/emergency-calls/${callId(1)}`)).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "INC-20261208-0001 신고 내용" }));
    const dialog = await screen.findByRole("dialog", { name: "신고 내용 · INC-20261208-0001" });
    expect(within(dialog).getByText(/감사 로그에 남습니다/)).toBeTruthy();
    expect(await within(dialog).findByText(`서울 가상구 ${SECRET_ADDRESS}`)).toBeTruthy();
    expect(within(dialog).getByText("81세 · 여")).toBeTruthy();
    expect(within(dialog).getByText("낙상 감지 뒤 담당자 무응답")).toBeTruthy();
    expect(state.audits).toEqual([callId(1)]);
    // 닫으면 받은 내용을 버리고, 다시 열면 다시 받습니다.
    fireEvent.click(within(dialog).getAllByRole("button", { name: "닫기" }).at(-1)!);
    await waitFor(() => expect(document.body.textContent).not.toContain(SECRET_ADDRESS));
    fireEvent.click(screen.getByRole("button", { name: "INC-20261208-0001 신고 내용" }));
    await screen.findByText(`서울 가상구 ${SECRET_ADDRESS}`);
    expect(state.audits).toEqual([callId(1), callId(1)]);
  });

  it("저장된 신고 내용을 읽지 못하면 안내를 보인다", async () => {
    openHistory("/mock-119", { reports: { [callId(1)]: null } });
    fireEvent.click(await screen.findByRole("button", { name: "INC-20261208-0001 신고 내용" }));
    expect(await screen.findByText(/저장된 신고 내용을 읽지 못했습니다/)).toBeTruthy();
  });
});

describe("AD-061 모의 119 접수 — 새 접수 강조", () => {
  it("새로 생긴 접수를 주기적으로 받아 맨 위에 '새 접수'로 강조한다", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { state } = openHistory("/mock-119");
    await screen.findByRole("rowheader", { name: /INC-20261208-0001/ });
    expect(screen.queryByText("새 접수")).toBeNull();
    state.calls.push(call(8));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MOCK119_REFRESH_MS);
    });
    const fresh = (await screen.findByRole("rowheader", { name: /INC-20261208-0008/ })).closest("tr")!;
    expect(within(fresh).getByText("새 접수")).toBeTruthy();
    expect(within(table()).getAllByRole("rowheader").map((h) => h.textContent!.slice(0, 17))).toEqual(["INC-20261208-0008", "INC-20261208-0001"]);
    expect(within(rowOf("INC-20261208-0001")).queryByText("새 접수")).toBeNull();
  });
});
