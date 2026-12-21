// 이슈 #194 `CM-060` 내 정보의 부재 설정 칸(F-RCP-06)을 mock 서버로 확인합니다.
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { checkAbsenceInput, kstFromLocalInput, localInputFromIso } from "../../features/absence/period.js";
import { renderApp, router } from "../../testing/renderApp.js";

afterEach(cleanup);

async function login(loginId: string, home: string) {
  const view = renderApp("/");
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: home });
  act(() => router.navigate!("/me"));
  return view;
}

/** 지금부터 `hours`시간 뒤의 한국 시간 입력 칸 값 */
const inHours = (hours: number) => localInputFromIso(new Date(Date.now() + hours * 60 * 60 * 1000).toISOString());

describe("CM-060 부재 설정 (이슈 194)", () => {
  it("생활지원사가 기간을 정해 저장하면 '부재 중'과 기간이 보이고, 해제하면 없어진다", async () => {
    await login("TEST-S01", "홈");
    expect(await screen.findByText("설정한 부재가 없습니다.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "부재 설정" }));
    fireEvent.change(screen.getByLabelText("시작"), { target: { value: inHours(-1) } });
    fireEvent.change(screen.getByLabelText("끝"), { target: { value: inHours(24) } });
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("부재 중")).toBeTruthy();
    expect(screen.getByRole("button", { name: "기간 바꾸기" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "부재 해제" }));
    fireEvent.click(await screen.findByRole("button", { name: "해제" }));
    expect(await screen.findByText("설정한 부재가 없습니다.")).toBeTruthy();
  });

  it("끝이 시작보다 앞서면 저장하지 않고 알려 준다", async () => {
    await login("TEST-S01", "홈");
    await screen.findByText("설정한 부재가 없습니다.");
    fireEvent.click(screen.getByRole("button", { name: "부재 설정" }));
    fireEvent.change(screen.getByLabelText("시작"), { target: { value: inHours(5) } });
    fireEvent.change(screen.getByLabelText("끝"), { target: { value: inHours(2) } });
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("끝 시각은 시작 시각보다 뒤여야 합니다.")).toBeTruthy();
    expect(screen.queryByText("부재 중")).toBeNull();
  });

  it("끝이 이미 지났으면 서버 거절(400)을 알려 준다", async () => {
    await login("TEST-S01", "홈");
    await screen.findByText("설정한 부재가 없습니다.");
    fireEvent.click(screen.getByRole("button", { name: "부재 설정" }));
    fireEvent.change(screen.getByLabelText("시작"), { target: { value: inHours(-5) } });
    fireEvent.change(screen.getByLabelText("끝"), { target: { value: inHours(-2) } });
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("끝 시각이 이미 지났습니다. 끝 시각을 다시 정해 주세요.")).toBeTruthy();
  });

  it("보호자의 내 정보에는 부재 설정 칸이 없다", async () => {
    await login("TEST-G01", "보호자 홈");
    await screen.findByText("역할");
    expect(screen.queryByRole("heading", { name: "부재 설정" })).toBeNull();
  });
});

describe("부재 기간 입력값", () => {
  it("입력 칸 값은 한국 시간 오프셋을 붙여 보내고, 서버 값은 한국 시간으로 칸에 넣는다", () => {
    expect(kstFromLocalInput("2026-12-20T09:00")).toBe("2026-12-20T09:00:00+09:00");
    expect(kstFromLocalInput("")).toBeNull();
    expect(localInputFromIso("2026-12-20T00:00:00Z")).toBe("2026-12-20T09:00");
  });

  it("빈 칸과 순서를 먼저 본다", () => {
    expect(checkAbsenceInput("", "2026-12-20T09:00")).toEqual({ problem: "startsAt" });
    expect(checkAbsenceInput("2026-12-20T09:00", "")).toEqual({ problem: "endsAt" });
    expect(checkAbsenceInput("2026-12-20T09:00", "2026-12-20T09:00")).toEqual({ problem: "order" });
    expect(checkAbsenceInput("2026-12-20T09:00", "2026-12-21T09:00")).toEqual({ body: { startsAt: "2026-12-20T09:00:00+09:00", endsAt: "2026-12-21T09:00:00+09:00" } });
  });
});
