// 이슈 #119 완료 조건 가운데 `CM-021` 보호자 가입을 화면에서 확인합니다(mock 서버 연결). 입력값은 모두 가상 값입니다.
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MOCK_INVITE_CODES } from "../../mocks/signupMock.js";
import { createHarness, renderApp, type Harness } from "../../testing/renderApp.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const FAKE = { name: "가상보호자", loginId: "guardian-test01@example.com", password: "fakepass12", phone: "010-0000-0000", relationship: "자녀" } as const;

async function enterCode(code: string) {
  fireEvent.change(await screen.findByLabelText("초대 코드"), { target: { value: code } });
  fireEvent.click(screen.getByRole("button", { name: "다음" }));
}

async function fillRest(values: Partial<Record<keyof typeof FAKE | "confirm", string>> = {}) {
  const v = { ...FAKE, confirm: FAKE.password, ...values };
  for (const [label, value] of [
    ["이름", v.name],
    ["로그인 ID", v.loginId],
    ["비밀번호", v.password],
    ["비밀번호 확인", v.confirm],
    ["전화번호", v.phone],
    ["어르신과의 관계", v.relationship],
  ] as const) {
    fireEvent.change(await screen.findByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByRole("checkbox", { name: "서비스 이용 약관에 동의합니다." }));
  fireEvent.click(screen.getByRole("checkbox", { name: "개인정보 수집·이용에 동의합니다." }));
}

const submit = () => fireEvent.click(screen.getByRole("button", { name: "가입" }));
const signupPosts = (h: Harness) => h.server.requests.filter((r) => r.method === "POST" && r.path === "/users");
const valueOf = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;

describe("CM-021 보호자 가입", () => {
  it("로그인 화면의 '보호자 가입(초대 코드)'로 들어가 코드와 정보를 넣으면 가입되고 보호자 홈이 보인다", async () => {
    const { harness } = renderApp("/login");
    fireEvent.click(await screen.findByRole("link", { name: /보호자 가입/ }));
    expect(await screen.findByRole("heading", { name: "보호자 가입" })).toBeTruthy();
    // 소문자와 빈칸이 섞여도 받습니다.
    await enterCode(` ${MOCK_INVITE_CODES.valid.toLowerCase()} `);
    await fillRest();
    expect(signupPosts(harness)).toHaveLength(0);
    submit();
    await waitFor(() => expect(harness.server.requests.some((r) => r.path.startsWith("/recipients"))).toBe(true));
    expect(screen.queryByRole("heading", { name: "보호자 가입" })).toBeNull();
    expect(screen.queryByText("관리자 승인을 기다리는 중입니다")).toBeNull();
    expect(signupPosts(harness)).toHaveLength(1);
  });

  it.each([
    ["쓴 코드", MOCK_INVITE_CODES.used],
    ["만료된 코드", MOCK_INVITE_CODES.expired],
  ])("%s면 1단계로 돌아가 '관리자에게 새 코드를 요청하세요'를 보이고, 넣은 정보는 남는다", async (_name, code) => {
    renderApp("/signup/guardian");
    await enterCode(code);
    await fillRest();
    submit();
    const message = await screen.findByText(/관리자에게 새 코드를 요청하세요/);
    const input = screen.getByLabelText("초대 코드");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toContain(message.id);
    expect(document.activeElement).toBe(input);

    await enterCode(MOCK_INVITE_CODES.valid);
    await screen.findByLabelText("이름");
    expect(valueOf("이름")).toBe(FAKE.name);
    expect(valueOf("어르신과의 관계")).toBe(FAKE.relationship);
  });

  it("코드가 비었거나 모양이 다르면 2단계로 가지 않는다", async () => {
    const { harness } = renderApp("/signup/guardian");
    await enterCode("");
    expect(await screen.findByText("초대 코드를 입력해 주세요.")).toBeTruthy();
    await enterCode("ABCD");
    expect(await screen.findByText(/초대 코드 12자를 그대로 입력해 주세요/)).toBeTruthy();
    expect(screen.queryByLabelText("이름")).toBeNull();
    expect(signupPosts(harness)).toHaveLength(0);
  });

  it("빈 칸과 동의하지 않은 약관은 서버에 보내지 않고 칸마다 오류를 보인다", async () => {
    const { harness } = renderApp("/signup/guardian");
    await enterCode(MOCK_INVITE_CODES.valid);
    await screen.findByLabelText("이름");
    expect(document.activeElement).toBe(screen.getByLabelText("이름"));
    fireEvent.change(screen.getByLabelText("비밀번호 확인"), { target: { value: "different1" } });
    submit();
    for (const text of [
      "이름을 입력해 주세요.",
      "로그인 ID를 입력해 주세요.",
      "비밀번호가 서로 다릅니다.",
      "전화번호를 입력해 주세요.",
      "어르신과의 관계를 입력해 주세요. 예: 자녀",
      "서비스 이용 약관에 동의해야 가입할 수 있습니다.",
      "개인정보 수집·이용에 동의해야 가입할 수 있습니다.",
    ]) {
      expect(await screen.findByText(text)).toBeTruthy();
    }
    expect(signupPosts(harness)).toHaveLength(0);
  });

  it("이미 있는 로그인 ID면 그 칸에 오류가 보이고, 고쳐서 같은 코드로 가입할 수 있다", async () => {
    const { harness } = renderApp("/signup/guardian", createHarness());
    await enterCode(MOCK_INVITE_CODES.valid);
    await fillRest();
    const taken = await harness.services.api.auth.signup({
      loginId: FAKE.loginId,
      password: FAKE.password,
      name: "가상담당자",
      phone: FAKE.phone,
      role: "CARE_WORKER",
      agencyId: "40000000-0000-4000-8000-000000000001",
      termsVersion: "v1",
      isTermsAgreed: true,
      isPrivacyAgreed: true,
    });
    expect(taken.status).toBe("PENDING");
    submit();
    expect(await screen.findByText("이미 사용 중인 로그인 ID입니다")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("로그인 ID"), { target: { value: "guardian-test02@example.com" } });
    submit();
    await waitFor(() => expect(screen.queryByRole("heading", { name: "보호자 가입" })).toBeNull());
  });

  it("2단계에서 뒤로 가면 1단계로 돌아가고, 1단계에서 뒤로 가면 로그인 화면이다", async () => {
    renderApp("/signup/guardian");
    await enterCode(MOCK_INVITE_CODES.valid);
    await screen.findByLabelText("이름");
    fireEvent.click(screen.getByRole("button", { name: /뒤로/ }));
    expect(valueOf("초대 코드")).toBe(MOCK_INVITE_CODES.valid);
    fireEvent.click(screen.getByRole("button", { name: /뒤로/ }));
    expect(await screen.findByRole("button", { name: "로그인" })).toBeTruthy();
  });

  it("'내용 보기'의 '동의하고 닫기'가 두 동의 체크를 켠다", async () => {
    renderApp("/signup/guardian");
    await enterCode(MOCK_INVITE_CODES.valid);
    fireEvent.click(await screen.findByRole("button", { name: "내용 보기" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "약관·개인정보 동의 내용" })).getByRole("button", { name: "동의하고 닫기" }));
    for (const name of ["서비스 이용 약관에 동의합니다.", "개인정보 수집·이용에 동의합니다."]) {
      await waitFor(() => expect((screen.getByRole("checkbox", { name }) as HTMLInputElement).checked).toBe(true));
    }
  });

  it("입력값(초대 코드·비밀번호·전화번호·이름)을 콘솔에 남기지 않는다", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
    renderApp("/signup/guardian");
    await enterCode(MOCK_INVITE_CODES.expired);
    await fillRest();
    submit();
    await screen.findByText(/관리자에게 새 코드를 요청하세요/);
    const printed = JSON.stringify(spies.flatMap((s) => s.mock.calls.map((c) => c.map(String))));
    for (const value of [MOCK_INVITE_CODES.expired, FAKE.password, FAKE.phone, FAKE.name]) expect(printed).not.toContain(value);
  });
});
