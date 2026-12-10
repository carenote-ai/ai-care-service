// 이슈 #137 완료 조건 가운데 `AD-062` 발송 실패 이력 부분을 화면 흐름으로 확인합니다.
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { failure } from "../../testing/fake/incidentHistory";
import { gets, openHistory } from "../../testing/fake/openHistory";

afterEach(cleanup);

const table = () => screen.getByRole("table", { name: "발송 실패 알림" });

describe("AD-062 발송 실패 이력", () => {
  it("푸시가 3회 실패한 알림이 시각·사건·단계·수신자·실패 사유·재시도 횟수·DLQ 처리 결과와 함께 보인다 (완료 조건 2)", async () => {
    const { server } = openHistory("/");
    fireEvent.click(within(await screen.findByRole("navigation", { name: "관리자 메뉴" })).getByRole("link", { name: "발송 실패" }));
    expect(await screen.findByRole("heading", { name: "발송 실패 이력", level: 1 })).toBeTruthy();
    const row = (await screen.findByRole("rowheader", { name: "INC-20261208-0001" })).closest("tr")!;
    expect(within(table()).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["시각", "사건", "단계", "수신자", "실패 사유", "재시도 횟수", "DLQ 처리 결과"]);
    expect(within(row).getByText("12월 8일 14:41:05")).toBeTruthy();
    expect(within(row).getByText("1차")).toBeTruthy();
    expect(within(row).getByText("가상담당자01 (생활지원사)")).toBeTruthy();
    expect(within(row).getByText("FCM_UNREGISTERED")).toBeTruthy();
    expect(within(row).getByText("3회")).toBeTruthy();
    expect(within(row).getByText("다음 단계로 넘김")).toBeTruthy();
    expect(gets(server, "/notifications")).toEqual(["/notifications?status=FAILED&limit=20"]);
  });

  it("읽기만 한다: 다시 보내기 버튼과 전화번호가 없다", async () => {
    openHistory("/delivery-failures");
    await screen.findByRole("rowheader", { name: "INC-20261208-0001" });
    expect(within(table()).queryAllByRole("button")).toEqual([]);
    expect(screen.queryByText(/전화/)).toBeNull();
  });

  it("아직 채워지지 않은 칸(DLQ 처리 결과·사유)은 '-'로, 사건 알림이 아닌 줄은 그렇게 보인다", async () => {
    openHistory("/delivery-failures", { failures: [failure(1, { dlqResult: null, failReason: null }), failure(2, { incident: null, step: null, receiver: null })] });
    const first = (await screen.findByRole("rowheader", { name: "INC-20261208-0001" })).closest("tr")!;
    expect(within(first).getAllByText("-")).toHaveLength(2);
    const second = screen.getByRole("rowheader", { name: "사건 알림 아님" }).closest("tr")!;
    expect(within(second).getByText("대상자 폰")).toBeTruthy();
  });

  it("실패한 알림이 없으면 안내를 보인다", async () => {
    openHistory("/delivery-failures", { failures: [] });
    expect(await screen.findByText("발송에 실패한 알림이 없습니다.")).toBeTruthy();
  });
});
