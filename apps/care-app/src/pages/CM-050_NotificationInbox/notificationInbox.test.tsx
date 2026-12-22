// 이슈 #180 CM-050 알림함을 mock 서버로 확인합니다(완료 조건: 최신순·긴급 일반 구분, 눌러서 도착 화면, 읽으면 읽지 않은 수가 줄어듦).
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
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

const tabs = () => within(screen.getByRole("navigation", { name: "주 메뉴" }));

describe("CM-050 알림함", () => {
  it("알림 탭을 누르면 긴급 탭에 긴급 알림이 최신순으로 보인다", async () => {
    await login("TEST-S01", "홈");
    fireEvent.click(tabs().getByRole("button", { name: /^알림/ }));
    expect(await screen.findByRole("heading", { name: "알림함" })).toBeTruthy();
    expect(await screen.findByText("[낙상 의심] 홍○○ 님")).toBeTruthy();
    expect(screen.getByText("안방 · 12:55 감지. 지금 확인해 주세요.")).toBeTruthy();
    // 일반 알림은 긴급 탭에 없다
    expect(screen.queryByText("보고서 보완 요청")).toBeNull();
    expect(screen.getAllByText("읽지 않음").length).toBe(1);
  });

  it("목록 위 제목은 한 번에 받은 줄 수를 건수처럼 보이지 않고 '최근 알림'이다(이슈 1098)", async () => {
    await login("TEST-S01", "홈");
    fireEvent.click(tabs().getByRole("button", { name: /^알림/ }));
    expect(await screen.findByRole("heading", { name: "최근 알림", level: 2 })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /^알림 \d+건$/ })).toBeNull();
  });

  it("일반 탭은 일반 알림만 최신순으로 보이고 읽은 알림에는 읽지 않음 표시가 없다", async () => {
    await login("TEST-S01", "홈");
    fireEvent.click(tabs().getByRole("button", { name: /^알림/ }));
    fireEvent.click(await screen.findByRole("tab", { name: "일반" }));
    await screen.findByText("보고서 보완 요청");
    const titles = screen.getAllByRole("listitem").map((li) => li.querySelector("strong")?.textContent);
    expect(titles).toEqual(["보고서 보완 요청", "문서 추출 완료", "기기 연결 끊김"]);
    const offline = screen.getByText("기기 연결 끊김").closest("li")!;
    expect(within(offline).queryByText("읽지 않음")).toBeNull();
    expect(within(screen.getByText("문서 추출 완료").closest("li")!).getByText("읽지 않음")).toBeTruthy();
  });

  it("사건이 아닌 알림을 누르면 도착 화면으로 가고 열람을 보고해 읽지 않은 수가 줄어든다", async () => {
    const view = await login("TEST-S01", "홈");
    await waitFor(() => expect(tabs().getByRole("button", { name: "알림, 읽지 않은 알림 3건" })).toBeTruthy());
    fireEvent.click(tabs().getByRole("button", { name: /^알림/ }));
    fireEvent.click(await screen.findByRole("tab", { name: "일반" }));
    fireEvent.click(await screen.findByText("보고서 보완 요청"));
    // 알림함을 떠나 보완 요청 화면(ST-071)으로 간다
    await waitFor(() => expect(screen.queryByRole("heading", { name: "알림함" })).toBeNull());
    await waitFor(() => expect(view.harness.server.notificationEvents).toEqual([{ notificationId: "32000000-0000-4000-8000-000000000002", status: "READ" }]));
    act(() => router.navigate!("/notifications"));
    await waitFor(() => expect(tabs().getByRole("button", { name: "알림, 읽지 않은 알림 2건" })).toBeTruthy());
  });

  it("사건 알림을 눌러도 알림함은 열람을 보고하지 않는다(사건 화면이 보고한다)", async () => {
    const view = await login("TEST-S01", "홈");
    fireEvent.click(tabs().getByRole("button", { name: /^알림/ }));
    fireEvent.click(await screen.findByText("[낙상 의심] 홍○○ 님"));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "알림함" })).toBeNull());
    expect(view.harness.server.notificationEvents).toEqual([]);
  });

  it("보호자는 자기 알림만 본다(담당자 알림이 보이지 않는다)", async () => {
    await login("TEST-G01", "보호자 홈");
    fireEvent.click(tabs().getByRole("button", { name: /^알림/ }));
    expect(await screen.findByText("[확인 필요] 홍○○ 님")).toBeTruthy();
    expect(screen.queryByText("[낙상 의심] 홍○○ 님")).toBeNull();
  });
});
