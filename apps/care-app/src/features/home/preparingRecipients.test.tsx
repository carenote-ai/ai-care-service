// 이슈 #956 완료 조건을 화면에서 확인합니다: 생활지원사 홈(CW-010)의 "운영 준비 중" 구역과 ST-040 체크리스트. 서버는 mock입니다.
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MOCK_PREPARING_RECIPIENT_ID } from "../../mocks/recipients.js";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";

afterEach(cleanup);

async function openHome(harness = createHarness()) {
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-S01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "홈" });
  return harness;
}

describe("CW-010 운영 준비 중 구역", () => {
  it("배정된 준비 중 대상자가 있으면 오늘 대상자 아래에 성명, 남은 조건 수, 첫 할 일이 보이고 누르면 ST-040으로 간다", async () => {
    await openHome();
    const section = (await screen.findByRole("heading", { name: "운영 준비 중" })).closest("section, div")!;
    const list = await screen.findByRole("list", { name: "운영 준비 중 대상자" });
    const row = within(list).getByRole("link", { name: /준비중어르신/ });
    expect(within(row).getByText("남은 조건 2개")).toBeTruthy();
    expect(within(row).getByText("감지 폰 켜기")).toBeTruthy();
    expect(section).toBeTruthy();
    // 오늘 대상자(위쪽 목록)에는 준비 중 대상자가 없습니다.
    expect(screen.getAllByText("준비중어르신")).toHaveLength(1);
    fireEvent.click(row);
    expect(await screen.findByRole("list", { name: "운영 준비 조건" })).toBeTruthy();
  });

  it("준비 중 대상자가 없으면 구역이 보이지 않는다", async () => {
    const harness = createHarness();
    harness.server.setPreparingRecipients(false);
    await openHome(harness);
    await screen.findByText("홍○○");
    expect(screen.queryByRole("heading", { name: "운영 준비 중" })).toBeNull();
  });
});

describe("ST-040 운영 준비 중 체크리스트", () => {
  it("맞은 조건은 체크, 빠진 조건은 할 일 한 줄이고, 알림을 받을 수 없는 담당자는 이름으로 보인다", async () => {
    await openHome();
    act(() => router.navigate!(`/recipients/${MOCK_PREPARING_RECIPIENT_ID}`));
    const list = await screen.findByRole("list", { name: "운영 준비 조건" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(5);
    expect(items[0]!.textContent).toContain("1·2차와 사회복지사 배정");
    expect(items[0]!.textContent).toContain("(완료)");
    expect(items[3]!.textContent).toContain("감지 폰 켜짐");
    expect(items[3]!.textContent).toContain("감지 폰을 켜 주세요");
    expect(await within(list).findByText("알림꺼짐담당자 님 알림 권한 필요")).toBeTruthy();
    expect(screen.getByText("남은 조건 2개")).toBeTruthy();
  });
});
