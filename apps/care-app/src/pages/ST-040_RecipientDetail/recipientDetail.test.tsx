// 이슈 #120 완료 조건을 화면에서 확인합니다 (mock 서버 연결).
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { renderApp, router } from "../../testing/renderApp.js";

afterEach(cleanup);

const ASSIGNED = "10000000-0000-4000-8000-000000000001";

async function open(recipientId = ASSIGNED) {
  renderApp("/");
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-S01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "홈" });
  act(() => router.navigate!(`/recipients/${recipientId}`));
}

describe("ST-040 대상자 상세", () => {
  it("개요에 기본 정보, 전화 걸기, 오늘 활동 요약(자세별·방별)이 보이고 주소는 없다", async () => {
    await open();
    expect(await screen.findByText("81세 · 여")).toBeTruthy();
    expect(screen.getByRole("link", { name: "전화 걸기" }).getAttribute("href")).toBe("tel:010-0000-0001");
    expect(await screen.findByText("1시간 5분")).toBeTruthy();
    expect(screen.getByText("침실 · 안방")).toBeTruthy();
    expect(document.body.textContent).not.toContain("주소");
  });

  it("활동 탭에서 날짜를 바꾸면 그 날짜의 요약과 그래프가 보이고 끊긴 시간대가 표시된다", async () => {
    await open();
    fireEvent.click(await screen.findByRole("tab", { name: "활동" }));
    fireEvent.change(screen.getByLabelText("날짜"), { target: { value: "2026-12-01" } });
    expect(await screen.findByText("10분")).toBeTruthy();
    expect(screen.getByText("3시 기기 끊김")).toBeTruthy();
    expect(screen.getByText("9시 활동량 50%")).toBeTruthy();
  });

  it("배정되지 않은 대상자는 볼 수 없다는 안내가 보인다", async () => {
    await open("10000000-0000-4000-8000-0000000000ff");
    expect(await screen.findByText(/볼 수 없습니다|권한/)).toBeTruthy();
  });
});
