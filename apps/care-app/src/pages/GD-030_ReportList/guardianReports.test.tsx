// 이슈 #145: 보호자 보고서 목록(GD-030)·보기(GD-031)를 mock 서버와 연결해 확인합니다.
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, renderApp } from "../../testing/renderApp.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

async function openReports() {
  const view = renderApp("/", createHarness());
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-G01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "보호자 홈" });
  fireEvent.click(screen.getByRole("button", { name: "보고서" }));
  return view;
}

describe("GD-030·GD-031 보호자 보고서", () => {
  it("새 글 표시가 붙은 테스트 보고서를 열면 전달본이 보이고, 돌아오면 표시가 사라진다", async () => {
    await openReports();
    const row = await screen.findByRole("link", { name: /건강하게 지내셨습니다/ });
    expect(row.textContent).toContain("[테스트]");
    expect(row.textContent).toContain("새 글");

    fireEvent.click(row);
    expect(await screen.findByText("물을 자주 드시게 해 주세요.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "02-000-0000" }).getAttribute("href")).toBe("tel:02-000-0000");
    expect(screen.getByText("[테스트] 시험용 보고서입니다.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /뒤로/ }));
    await waitFor(() => expect(screen.getByRole("link", { name: /건강하게 지내셨습니다/ }).textContent).not.toContain("새 글"));
  });
});
