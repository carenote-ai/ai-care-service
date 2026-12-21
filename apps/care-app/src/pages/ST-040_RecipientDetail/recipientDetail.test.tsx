// 이슈 #120·#121(기기 탭) 완료 조건을 화면에서 확인합니다 (mock 서버 연결).
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";

afterEach(cleanup);

const ASSIGNED = "10000000-0000-4000-8000-000000000001";

async function open(recipientId = ASSIGNED, loginId = "TEST-S01", harness = createHarness()) {
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: loginId === "TEST-W01" ? "대시보드" : "홈" });
  act(() => router.navigate!(`/recipients/${recipientId}`));
}

describe("ST-040 대상자 상세", () => {
  it("탭 위에 이름·나이·상태·전화가 늘 보이고 주소는 없다", async () => {
    await open();
    expect(await screen.findByText("81세 · 여성")).toBeTruthy();
    expect(screen.getByRole("link", { name: "전화 걸기" }).getAttribute("href")).toBe("tel:010-0000-0001");
    expect(screen.getByText("010-0000-0001")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "기기" }));
    expect(screen.getByText("81세 · 여성")).toBeTruthy();
    expect(document.body.textContent).not.toContain("주소");
  });

  it("개요에 끊긴 카메라 안내, 오늘 활동(최근 활동·자세·많이 있던 곳), 담당자가 보인다", async () => {
    await open();
    expect(await screen.findByText("거실 카메라가 끊겨 있습니다")).toBeTruthy();
    expect(await screen.findByText("서 있음 1시간 5분 · 앉음 2시간 · 누움 30분")).toBeTruthy();
    expect(screen.getByText("안방 1시간 30분")).toBeTruthy();
    expect(screen.getByText("최근 활동")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "담당자" })).toBeTruthy();
  });

  it("활동 탭에서 날짜를 바꾸면 그 날짜의 요약과 2시간 단위 그래프가 보이고 끊긴 시간대가 표시된다", async () => {
    await open();
    fireEvent.click(await screen.findByRole("tab", { name: "활동" }));
    fireEvent.change(screen.getByLabelText("날짜"), { target: { value: "2026-12-01" } });
    expect(await screen.findByText("10분")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "카메라(방)별 활동 시간" })).toBeTruthy();
    expect(screen.getByText("2~4시 기기 끊김")).toBeTruthy();
    expect(screen.getByText("8~10시 활동량 50%")).toBeTruthy();
    expect(screen.getByText("기기가 끊겨 있던 시간")).toBeTruthy();
  });

  it("활동 탭의 앞날·뒷날 버튼으로 날짜를 옮기고, 오늘에서는 뒷날을 누를 수 없다", async () => {
    await open();
    fireEvent.click(await screen.findByRole("tab", { name: "활동" }));
    await screen.findByRole("heading", { name: "자세별 시간" });
    const next = screen.getByRole("button", { name: "뒷날" }) as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "앞날" }));
    expect(await screen.findByText("10분")).toBeTruthy();
    expect((screen.getByRole("button", { name: "뒷날" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    ["TEST-S01", 1],
    ["TEST-W01", 0],
  ])("안부확인 탭의 '입력'은 생활지원사에게만 보인다 (%s)", async (loginId, count) => {
    await open(ASSIGNED, loginId);
    fireEvent.click(await screen.findByRole("tab", { name: "안부확인" }));
    await screen.findByRole("list", { name: "안부확인 기록" }).catch(() => screen.findByText("안부확인 기록이 없습니다."));
    expect(screen.queryAllByRole("button", { name: "입력" })).toHaveLength(count);
  });

  it("전화번호를 받지 못하면 번호 글자와 '전화 걸기'가 없다", async () => {
    const { server, cookieJar } = createHarness();
    const withoutPhone: typeof fetch = async (input, init) => {
      const res = await server.fetch(input, init);
      if (!String(input instanceof Request ? input.url : input).endsWith(`/recipients/${ASSIGNED}`)) return res;
      const body = (await res.json()) as { data: object };
      return new Response(JSON.stringify({ ...body, data: { ...body.data, phone: null } }), { status: res.status, headers: res.headers });
    };
    await open(ASSIGNED, "TEST-S01", createHarness({ server, cookieJar, fetch: withoutPhone }));
    expect(await screen.findByText("81세 · 여성")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "전화 걸기" })).toBeNull();
    expect(document.body.textContent).not.toContain("010-0000-0001");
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
