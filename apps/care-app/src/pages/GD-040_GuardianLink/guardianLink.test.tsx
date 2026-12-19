// 이슈 #1002: 로그인한 보호자의 어르신 추가(GD-040, `POST /guardians`)를 mock 서버와 연결해 확인합니다.
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { INVITE_UNUSABLE_MESSAGE, INVITE_USED_MESSAGE } from "../../features/signup/guardianForm.js";
import { MOCK_INVITE_CODES } from "../../mocks/signupMock.js";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

async function login(loginId: string, home: string) {
  renderApp("/", createHarness());
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: home });
  act(() => router.navigate!("/me"));
  await screen.findByRole("heading", { name: "내 정보" });
}

/** CM-060 내 정보의 "어르신 추가"로 GD-040을 엽니다. */
async function openLinkFromMyInfo() {
  await login("TEST-G01", "보호자 홈");
  fireEvent.click(screen.getByRole("link", { name: "어르신 추가" }));
  await screen.findByRole("heading", { name: "어르신 추가" });
}

function fill(code: string, relationship = "자녀") {
  fireEvent.change(screen.getByLabelText("초대 코드"), { target: { value: code } });
  fireEvent.change(screen.getByLabelText("어르신과의 관계"), { target: { value: relationship } });
  fireEvent.click(screen.getByRole("button", { name: "연결" }));
}

describe("GD-040 어르신 추가", () => {
  it("CM-060에서 들어와 코드와 관계를 넣고 연결하면 GD-010에 새 어르신 카드가 보인다", async () => {
    await openLinkFromMyInfo();
    fill(` ${MOCK_INVITE_CODES.valid.toLowerCase()} `);
    await screen.findByRole("heading", { name: "보호자 홈" });
    expect(await screen.findByRole("heading", { name: "김○○" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "홍○○" })).toBeTruthy();
  });

  it.each([
    ["쓴 코드", MOCK_INVITE_CODES.used, INVITE_USED_MESSAGE],
    ["만료·취소·없는 코드", MOCK_INVITE_CODES.expired, INVITE_UNUSABLE_MESSAGE],
    ["이미 연결된 어르신의 코드", MOCK_INVITE_CODES.alreadyLinked, "이미 연결된 어르신입니다."],
  ])("%s는 코드 칸에 사유를 보이고 화면에 남는다", async (_label, code, message) => {
    await openLinkFromMyInfo();
    fill(code);
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "어르신 추가" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("초대 코드")));
    expect((screen.getByLabelText("어르신과의 관계") as HTMLInputElement).value).toBe("자녀");
  });

  it("코드 모양이 다르거나 관계가 비면 보내지 않고 칸 옆에 알린다", async () => {
    await openLinkFromMyInfo();
    fill("ABCD-EFGH", " ");
    expect(await screen.findByText("초대 코드 12자를 그대로 입력해 주세요. 예: ABCD-EFGH-JKMN")).toBeTruthy();
    expect(screen.getByText("어르신과의 관계를 입력해 주세요. 예: 자녀")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "어르신 추가" })).toBeTruthy();
  });

  it("담당자의 내 정보에는 어르신 추가가 없다", async () => {
    await login("TEST-S02", "홈");
    expect(screen.queryByRole("link", { name: "어르신 추가" })).toBeNull();
  });
});
