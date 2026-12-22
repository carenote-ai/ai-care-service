// 이슈 #190 SW-040 통계 화면을 mock 서버로 확인합니다(완료 조건 6의 화면 쪽: 메뉴가 보이고 통계가 열린다).
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { renderApp, router } from "../../testing/renderApp.js";

afterEach(cleanup);

async function login(loginId: string, home: string) {
  const view = renderApp("/");
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: home });
  return view;
}

describe("SW-040 통계", () => {
  it("사회복지사가 열면 사건 수·오탐률·응답 시간·종료 비율·보고서 승인 시간이 보인다", async () => {
    await login("TEST-W01", "대시보드");
    act(() => router.navigate!("/sw/statistics"));
    expect(await screen.findByRole("heading", { name: "사건 수" })).toBeTruthy();
    expect(within(screen.getByLabelText("사건 수 요약")).getByText("전체").nextElementSibling?.textContent).toBe("12 건");
    expect(screen.getByText("60%")).toBeTruthy(); // 오탐률
    expect(screen.getByText("낙상")).toBeTruthy();
    expect(screen.getByText("오탐")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "발송 → 열람" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "발송 → 조치" })).toBeTruthy();
    expect(screen.getByText("35초")).toBeTruthy();
    expect(screen.getByText("1차에서 종료")).toBeTruthy();
    expect(screen.getByText("119 전환")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "보고서 승인까지 걸린 시간" })).toBeTruthy();
    expect(screen.getByText("복구 뒤 이어 간 사건")).toBeTruthy();
    // 집계에서 테스트 사건을 빼는 것을 화면에 알립니다(#1097).
    expect(screen.getByText("테스트 사건은 빼고 셉니다.")).toBeTruthy();
  });

  it("기간 버튼을 바꾸면 그 기간으로 다시 받고 직접 고르기에는 날짜 칸이 나온다", async () => {
    await login("TEST-W01", "대시보드");
    act(() => router.navigate!("/sw/statistics"));
    await screen.findByRole("heading", { name: "사건 수" });
    const group = screen.getByRole("group", { name: "기간" });
    expect(within(group).getByRole("button", { name: "최근 7일" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(group).getByRole("button", { name: "오늘" }));
    expect(within(group).getByRole("button", { name: "오늘" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(group).getByRole("button", { name: "직접 고르기" }));
    expect(screen.getByLabelText("시작 날짜")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("시작 날짜"), { target: { value: "2999-01-01" } });
    expect(await screen.findByText("시작 날짜는 끝 날짜보다 늦을 수 없습니다.")).toBeTruthy();
  });

  it("사회복지사가 아닌 담당자가 경로로 들어오면 열람 불가 안내가 보인다(403)", async () => {
    await login("TEST-S01", "홈");
    act(() => router.navigate!("/sw/statistics"));
    expect(await screen.findByText("이 내용을 볼 수 없습니다")).toBeTruthy();
  });

  it("모바일에서는 내 정보 안에 통계 링크가 있고 사회복지사에게만 보인다", async () => {
    await login("TEST-W01", "대시보드");
    act(() => router.navigate!("/me"));
    const link = await screen.findByRole("link", { name: /통계/ });
    expect(link.getAttribute("href")).toBe("/sw/statistics");
    cleanup();
    await login("TEST-S01", "홈");
    act(() => router.navigate!("/me"));
    await screen.findByRole("heading", { name: "내 정보" });
    expect(screen.queryByRole("link", { name: /통계/ })).toBeNull();
  });
});
