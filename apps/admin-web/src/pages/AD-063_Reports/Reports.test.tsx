// 이슈 #155 완료 조건을 `AD-063` 보고서·안부확인 조회 화면 흐름으로 확인합니다.
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { openReports, RAW_CONTENT_KEYS, SECRET_EVIDENCE, SECRET_MEMO } from "../../testing/fake/reports";

afterEach(cleanup);

const reportTable = () => screen.getByRole("table", { name: "보고서" });
const visitLogTable = () => screen.getByRole("table", { name: "안부확인" });
const posts = (server: ReturnType<typeof openReports>["server"]) => server.requests.filter((r) => r.method === "POST" && r.path.endsWith("/sensitive-views"));

describe("AD-063 보고서·안부확인 조회", () => {
  it("메뉴에서 열면 보고서 표(대상자, 날짜, 종류, 상태, 전달 결과)와 안부확인 표가 보인다", async () => {
    openReports("/");
    fireEvent.click(within(await screen.findByRole("navigation", { name: "관리자 메뉴" })).getByRole("link", { name: "보고서 조회" }));
    expect(await screen.findByRole("heading", { name: "보고서·안부확인 조회", level: 1 })).toBeTruthy();
    await screen.findAllByRole("rowheader", { name: "가상대상자01" });
    expect(within(reportTable()).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["대상자", "날짜", "종류", "상태", "전달 결과", "내용"]);
    const report = within(reportTable()).getByRole("button", { name: "가상대상자01 2026년 12월 8일 일일 리포트 보기" }).closest("tr")!;
    expect(within(report).getByText("2026년 12월 8일")).toBeTruthy();
    expect(within(report).getByText("일일 리포트")).toBeTruthy();
    expect(within(report).getByText("승인됨")).toBeTruthy();
    expect(within(report).getByText("전달 완료")).toBeTruthy();
    const record = within(visitLogTable()).getByRole("rowheader", { name: "가상대상자01" }).closest("tr")!;
    expect(within(record).getByText("건강 주의 · 식사 확인 · 복약 복용 · 정서 안정")).toBeTruthy();
    const document = within(visitLogTable()).getByRole("rowheader", { name: "가상대상자02" }).closest("tr")!;
    expect(within(document).getByText("문서 추출 실패")).toBeTruthy();
  });

  it("민감 항목이 가려진 채로 보인다 (완료 조건 1)", async () => {
    openReports();
    fireEvent.click(await screen.findByRole("button", { name: "가상대상자01 2026년 12월 8일 일일 리포트 보기" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findAllByText("건강 이상")).not.toHaveLength(0);
    expect(within(dialog).getByText("보통")).toBeTruthy();
    expect(within(dialog).getByText(/건강 상세·감지 근거·메모 원문은 가려져 있습니다/)).toBeTruthy();
    expect(screen.queryByText(SECRET_EVIDENCE)).toBeNull();
  });

  it("사유 없이 펼칠 수 없고, 펼치면 사유가 감사 로그에 남는다 (완료 조건 2)", async () => {
    const { server, state } = openReports();
    fireEvent.click(await screen.findByRole("button", { name: "가상대상자01 2026년 12월 8일 일일 리포트 보기" }));
    const dialog = await screen.findByRole("dialog");
    const reveal = await within(dialog).findByRole("button", { name: "펼치기" });
    expect((reveal as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("펼치는 사유"), { target: { value: "   " } });
    expect((reveal as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(reveal.closest("form")!);
    expect(posts(server)).toEqual([]);

    fireEvent.change(within(dialog).getByLabelText("펼치는 사유"), { target: { value: " 민원 확인 " } });
    fireEvent.click(reveal);
    expect(await within(dialog).findByText(SECRET_EVIDENCE)).toBeTruthy();
    expect(posts(server).map((r) => r.body)).toEqual([{ reason: "민원 확인" }]);
    expect(state.audits).toEqual([{ target: "REPORT", id: "00000000-0000-4000-8000-000000063001", reason: "민원 확인" }]);
  });

  it("본문은 한국어 칸 이름과 이름표로 보이고 영문 칸 이름·코드·ISO 시각이 그대로 나오지 않는다", async () => {
    openReports();
    fireEvent.click(await screen.findByRole("button", { name: "가상대상자01 2026년 12월 8일 일일 리포트 보기" }));
    let dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("자세별 시간(분)");
    expect(within(dialog).getByText("가동률(%)")).toBeTruthy();
    expect(within(dialog).getByText("낙상")).toBeTruthy();
    expect(within(dialog).getByText("오탐")).toBeTruthy();
    for (const raw of RAW_CONTENT_KEYS) expect(within(dialog).queryByText(raw), raw).toBeNull();
    fireEvent.click(within(dialog).getAllByRole("button", { name: "닫기" }).at(-1)!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const incident = within(reportTable()).getAllByRole("button").find((b) => b.getAttribute("aria-label")?.endsWith("사건 보고서 보기"))!;
    fireEvent.click(incident);
    dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("사고 종류");
    expect(within(dialog).getByText("발생 시각")).toBeTruthy();
    expect(within(dialog).getByText("거실")).toBeTruthy();
    for (const raw of RAW_CONTENT_KEYS) expect(within(dialog).queryByText(raw), raw).toBeNull();
  });

  it("다른 보고서를 열면 앞 보고서의 내용이 그려지지 않는다", async () => {
    openReports();
    fireEvent.click(await screen.findByRole("button", { name: "가상대상자01 2026년 12월 8일 일일 리포트 보기" }));
    let dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("자세별 시간(분)");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "닫기" }).at(-1)!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(within(reportTable()).getAllByRole("button").find((b) => b.getAttribute("aria-label")?.endsWith("사건 보고서 보기"))!);
    dialog = screen.getByRole("dialog");
    expect(within(dialog).queryByText("자세별 시간(분)")).toBeNull();
    expect(within(dialog).queryByText("일일 리포트")).toBeNull();
  });

  it("창을 닫았다 다시 열면 다시 가려져 있다", async () => {
    openReports();
    const open = async () => fireEvent.click(await screen.findByRole("button", { name: "가상대상자01 2026년 12월 8일 일일 리포트 보기" }));
    await open();
    let dialog = await screen.findByRole("dialog");
    fireEvent.change(await within(dialog).findByLabelText("펼치는 사유"), { target: { value: "민원 확인" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "펼치기" }));
    await within(dialog).findByText(SECRET_EVIDENCE);
    fireEvent.click(within(dialog).getAllByRole("button", { name: "닫기" }).at(-1)!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await open();
    dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("button", { name: "펼치기" });
    expect(screen.queryByText(SECRET_EVIDENCE)).toBeNull();
  });

  it("관리자 화면에 수정·승인 버튼이 없다 (완료 조건 3)", async () => {
    openReports();
    await screen.findAllByRole("rowheader", { name: "가상대상자01" });
    const names = () => screen.getAllByRole("button").map((b) => b.textContent ?? "");
    const forbidden = /수정|승인|반려|일괄|재전송|다시 만들기/;
    expect(names().filter((name) => forbidden.test(name))).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "가상대상자01 2026년 12월 8일 일일 리포트 보기" }));
    await within(await screen.findByRole("dialog")).findAllByText("건강 이상");
    expect(names().filter((name) => forbidden.test(name))).toEqual([]);
    fireEvent.click(within(screen.getByRole("dialog")).getAllByRole("button", { name: "닫기" }).at(-1)!);
    fireEvent.click(screen.getByRole("button", { name: "가상대상자01 2026년 12월 8일 안부확인 보기" }));
    await within(await screen.findByRole("dialog")).findByText("메모");
    expect(names().filter((name) => forbidden.test(name))).toEqual([]);
  });

  it("안부확인 표에서 메모 원문이 가려져 있고, 사유를 넣어 펼치면 원문이 보인다 (완료 조건 4)", async () => {
    const { server, state } = openReports();
    const record = (await screen.findAllByRole("rowheader", { name: "가상대상자01" })).map((h) => h.closest("tr")!).find((tr) => visitLogTable().contains(tr))!;
    expect(within(record).getByText("가려짐")).toBeTruthy();
    fireEvent.click(within(record).getByRole("button", { name: "가상대상자01 2026년 12월 8일 안부확인 보기" }));
    const dialog = await screen.findByRole("dialog");
    const sensitive = await within(dialog).findByLabelText("민감 항목", { selector: "dl" });
    expect(within(sensitive).getAllByText("가려짐")).toHaveLength(4);
    expect(screen.queryByText(SECRET_MEMO)).toBeNull();
    expect(within(dialog).getByText("주의")).toBeTruthy();

    const reveal = within(dialog).getByRole("button", { name: "펼치기" });
    expect((reveal as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("펼치는 사유"), { target: { value: "보호자 민원 확인" } });
    fireEvent.click(reveal);
    expect(await within(dialog).findByText(SECRET_MEMO)).toBeTruthy();
    expect(within(dialog).getByText("36.8℃")).toBeTruthy();
    expect(within(dialog).queryByText("가려짐")).toBeNull();
    expect(posts(server).map((r) => r.path)).toEqual(["/visit-logs/00000000-0000-4000-8000-000000063101/sensitive-views"]);
    expect(state.audits).toEqual([{ target: "VISIT_LOG", id: "00000000-0000-4000-8000-000000063101", reason: "보호자 민원 확인" }]);
  });
});
