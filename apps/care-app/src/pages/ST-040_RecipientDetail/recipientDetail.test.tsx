// 이슈 #120·#121(기기 탭) 완료 조건을 화면에서 확인합니다 (mock 서버 연결).
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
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

  async function deviceCard(name: string) {
    await open();
    fireEvent.click(await screen.findByRole("tab", { name: "기기" }));
    return within((await screen.findByRole("heading", { name })).closest("section")!);
  }

  it("기기 탭에서 끊긴 기기는 '주의'와 마지막 신호 때의 배터리·충전 여부가 보인다", async () => {
    const card = await deviceCard("거실 · 창가");
    expect(card.getByText("주의")).toBeTruthy();
    expect(card.getByText("끊김")).toBeTruthy();
    expect(card.getByText("12% · 충전 안 함")).toBeTruthy();
    expect(card.getByText("마지막 신호 때 배터리")).toBeTruthy();
  });

  it("기기 탭에서 경고가 있는 기기에 경고 이름이 보인다", async () => {
    const card = await deviceCard("거실 · 창가");
    const warnings = within(card.getByRole("list", { name: "경고" }));
    expect(warnings.getByText("배터리 부족")).toBeTruthy();
    expect(warnings.getByText("오래 끊김")).toBeTruthy();
  });

  it("기기 탭에서 인증 실패로 끊긴 기기는 '인증 실패'로 구분된다", async () => {
    const card = await deviceCard("현관 · 입구");
    expect(card.getByText("주의")).toBeTruthy();
    expect(card.getByText("인증 실패")).toBeTruthy();
  });

  it("기기 탭에서 온라인 기기는 '온라인'이고, 폐기한 기기는 '주의' 없이 '폐기됨'으로 보인다", async () => {
    const online = await deviceCard("침실 · 안방");
    expect(online.getByText("온라인")).toBeTruthy();
    expect(online.queryByText("주의")).toBeNull();
    expect(online.queryByRole("list", { name: "경고" })).toBeNull();
    const revoked = within(screen.getByRole("heading", { name: "주방 · 예전 폰" }).closest("section")!);
    expect(revoked.getByText("폐기됨")).toBeTruthy();
    expect(revoked.queryByText("주의")).toBeNull();
  });

  it("배정되지 않은 대상자는 볼 수 없다는 안내가 보인다", async () => {
    await open("10000000-0000-4000-8000-0000000000ff");
    expect(await screen.findByText(/볼 수 없습니다|권한/)).toBeTruthy();
  });
});
