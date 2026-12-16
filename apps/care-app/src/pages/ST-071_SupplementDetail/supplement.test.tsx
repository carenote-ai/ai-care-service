// 이슈 #156 완료 조건(반려 → 생활지원사 화면의 사유·누락 항목 → 보완 완료)을 화면에서 확인합니다 (mock 서버 연결).
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";

afterEach(cleanup);

async function login(loginId: string) {
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: loginId === "TEST-W01" ? "대시보드" : "홈" });
}

const REPORT = "60000000-0000-4000-8000-000000000001";

describe("SW-032·ST-070·ST-071 반려와 보완", () => {
  it("사유를 써야 반려할 수 있고, 생활지원사에게 사유와 누락 항목이 보이며, 보완 완료하면 다시 생성 중이 된다", async () => {
    const view = renderApp("/");
    await login("TEST-W01");
    act(() => router.navigate!(`/sw/reports/${REPORT}`));
    fireEvent.click(await screen.findByRole("button", { name: "반려" }));
    const dialog = screen.getByRole("dialog", { name: "보고서 반려" });
    expect((within(dialog).getByRole("button", { name: "반려" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("반려 사유"), { target: { value: "종료 시각이 비어 있습니다." } });
    fireEvent.click(within(dialog).getByRole("button", { name: "반려" }));
    await screen.findByText("반려했습니다.");

    cleanup();

    // 같은 서버에 생활지원사로 다시 들어옵니다. 앞 사람의 로그인 쿠키는 지웁니다.
    view.harness.cookieJar.set(null);
    renderApp("/", createHarness({ server: view.harness.server }));
    await login("TEST-S01");
    act(() => router.navigate!("/supplements"));
    fireEvent.click(await screen.findByRole("link", { name: /홍○○/ }));
    expect(await screen.findByText("종료 시각이 비어 있습니다.")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "누락 항목" })).getByText("종료 시각")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "보완 완료(다시 생성 요청)" }));
    expect(await screen.findByText("보고서를 다시 만들고 있습니다.")).toBeTruthy();
    expect(await screen.findByText("다시 생성 중")).toBeTruthy();
  });
});
