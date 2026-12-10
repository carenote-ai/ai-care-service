// 이슈 #87 완료 조건을 화면에서 확인합니다(mock 서버 연결). 입력값은 모두 가상 값입니다.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalAlertButton } from "../../features/signup/ApprovalAlertButton.js";
import type { PushPlugin } from "../../push/pushRegistration.js";
import { SessionProvider } from "../../session/SessionProvider.js";
import { createHarness, renderApp, router, type Harness } from "../../testing/renderApp.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** 시험용 가상 값. 실제 개인정보가 아닙니다. */
const FAKE = {
  name: "가상○○",
  loginId: "signup-test01@example.com",
  password: "fakepass12",
  phone: "010-0000-0000",
} as const;

async function fillSignup(values: Partial<Record<keyof typeof FAKE | "confirm", string>> = {}) {
  const v = { ...FAKE, confirm: FAKE.password, ...values };
  fireEvent.change(await screen.findByLabelText("이름"), { target: { value: v.name } });
  fireEvent.change(screen.getByLabelText("로그인 ID"), { target: { value: v.loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: v.password } });
  fireEvent.change(screen.getByLabelText("비밀번호 확인"), { target: { value: v.confirm } });
  fireEvent.change(screen.getByLabelText("전화번호"), { target: { value: v.phone } });
  fireEvent.click(screen.getByRole("radio", { name: "사회복지사" }));
  await screen.findByRole("option", { name: "시범 기관" });
  fireEvent.change(screen.getByLabelText("소속 기관"), { target: { value: "40000000-0000-4000-8000-000000000001" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "서비스 이용 약관에 동의합니다." }));
  fireEvent.click(screen.getByRole("checkbox", { name: "개인정보 수집·이용에 동의합니다." }));
}

const submit = () => fireEvent.click(screen.getByRole("button", { name: "가입 신청" }));

async function logIn(loginId: string, password = "x") {
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: password } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
}

async function logOut() {
  fireEvent.click(await screen.findByRole("button", { name: "로그아웃" }));
  await screen.findByRole("button", { name: "로그인" });
}

const signupPosts = (h: Harness) => h.server.requests.filter((r) => r.method === "POST" && r.path === "/users");

describe("CM-020 담당자 가입", () => {
  it("로그인 화면의 '담당자 가입'으로 들어가고, 승인 안내 문구와 역할 두 개만 보인다", async () => {
    renderApp("/login");
    fireEvent.click(await screen.findByRole("link", { name: "담당자 가입" }));
    expect(await screen.findByRole("heading", { name: "담당자 가입" })).toBeTruthy();
    expect(screen.getByText("가입 후 관리자 승인이 필요합니다.")).toBeTruthy();
    const roles = within(screen.getByRole("radiogroup", { name: "신청 역할" })).getAllByRole("radio");
    expect(roles.map((r) => r.closest("div")?.textContent)).toEqual(["생활지원사", "사회복지사"]);
    expect(screen.queryByRole("radio", { name: "관리자" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "보호자" })).toBeNull();
  });

  it("가입하면 승인 대기 화면이 보이고 신청 정보 요약·새로 고침·로그아웃·알림 받기가 있다", async () => {
    const { harness } = renderApp("/signup/care");
    await fillSignup();
    submit();
    expect(await screen.findByText("관리자 승인을 기다리는 중입니다")).toBeTruthy();
    const summary = within(screen.getByLabelText("신청 정보"));
    expect(summary.getByText(FAKE.name)).toBeTruthy();
    expect(summary.getByText("사회복지사")).toBeTruthy();
    expect(summary.getByText("시범 기관")).toBeTruthy();
    expect(summary.getByText("승인 대기")).toBeTruthy();
    expect(screen.getByRole("button", { name: "새로 고침" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "로그아웃" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "승인되면 알림 받기" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "주 메뉴" })).toBeNull();
    expect(signupPosts(harness)).toHaveLength(1);
  });

  it("이미 있는 로그인 ID로 가입하면 로그인 ID 칸 아래에 '이미 사용 중인 로그인 ID입니다'가 보인다", async () => {
    const harness = createHarness();
    const first = await harness.services.api.auth.signup({
      loginId: FAKE.loginId,
      password: FAKE.password,
      name: FAKE.name,
      phone: FAKE.phone,
      role: "CARE_WORKER",
      agencyId: "40000000-0000-4000-8000-000000000001",
      termsVersion: "v1",
      isTermsAgreed: true,
      isPrivacyAgreed: true,
    });
    expect(first.status).toBe("PENDING");
    renderApp("/signup/care", harness);
    await fillSignup();
    submit();
    const message = await screen.findByText("이미 사용 중인 로그인 ID입니다");
    const input = screen.getByLabelText("로그인 ID");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toContain(message.id);
    expect(screen.queryByText("관리자 승인을 기다리는 중입니다")).toBeNull();
  });

  it("빈 칸과 규칙에 맞지 않는 값은 서버에 보내지 않고 칸마다 오류를 보인다", async () => {
    const { harness } = renderApp("/signup/care");
    await screen.findByRole("option", { name: "시범 기관" });
    submit();
    expect(await screen.findByText("이름을 입력해 주세요.")).toBeTruthy();
    expect(screen.getByText("로그인 ID를 입력해 주세요.")).toBeTruthy();
    expect(screen.getByText("비밀번호는 8자 이상, 영문과 숫자를 모두 넣어 주세요.")).toBeTruthy();
    expect(screen.getByText("전화번호를 입력해 주세요.")).toBeTruthy();
    expect(screen.getByText("신청 역할을 골라 주세요.")).toBeTruthy();
    expect(screen.getByText("소속 기관을 골라 주세요.")).toBeTruthy();
    expect(screen.getByText("서비스 이용 약관에 동의해야 가입할 수 있습니다.")).toBeTruthy();
    expect(screen.getByText("개인정보 수집·이용에 동의해야 가입할 수 있습니다.")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText("이름"));
    expect(signupPosts(harness)).toHaveLength(0);
  });

  it("이메일 형식이 아닌 ID, 숫자 없는 비밀번호, 서로 다른 비밀번호 확인을 거른다", async () => {
    const { harness } = renderApp("/signup/care");
    await fillSignup({ loginId: "not-an-email", password: "onlyletters", confirm: "different1" });
    submit();
    expect(await screen.findByText("로그인 ID를 이메일 형식으로 입력해 주세요.")).toBeTruthy();
    expect(screen.getByText("비밀번호는 8자 이상, 영문과 숫자를 모두 넣어 주세요.", { selector: ".form-hint-invalid" })).toBeTruthy();
    expect(screen.getByText("비밀번호가 서로 다릅니다.")).toBeTruthy();
    expect(signupPosts(harness)).toHaveLength(0);
  });

  it("'내용 보기'는 CM-022 창을 열고, '동의하고 닫기'가 두 동의 체크를 켠다", async () => {
    renderApp("/signup/care");
    fireEvent.click(await screen.findByRole("button", { name: "내용 보기" }));
    const dialog = await screen.findByRole("dialog", { name: "약관·개인정보 동의 내용" });
    const d = within(dialog);
    expect(d.getByRole("tab", { name: "서비스 이용 약관" }).getAttribute("aria-selected")).toBe("true");
    expect(d.getByText(/가상 데이터로 운영합니다/)).toBeTruthy();
    fireEvent.click(d.getByRole("tab", { name: "개인정보 수집·이용" }));
    expect(d.getByText("이름, 로그인 ID(이메일), 전화번호, 소속 기관")).toBeTruthy();
    expect(d.getByText("교육 과정이 끝나면 모두 삭제합니다.")).toBeTruthy();
    expect(d.getByText(/버전 v1/)).toBeTruthy();
    fireEvent.click(d.getByRole("button", { name: "동의하고 닫기" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((screen.getByRole("checkbox", { name: "서비스 이용 약관에 동의합니다." }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: "개인정보 수집·이용에 동의합니다." }) as HTMLInputElement).checked).toBe(true);
  });

  it("입력값(비밀번호·전화번호)을 콘솔에 남기지 않는다", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
    renderApp("/signup/care");
    await fillSignup();
    submit();
    await screen.findByText("관리자 승인을 기다리는 중입니다");
    const printed = spies.flatMap((s) => s.mock.calls.flat().map(String)).join("\n");
    expect(printed).not.toContain(FAKE.password);
    expect(printed).not.toContain(FAKE.phone);
  });
});

describe("CM-030 승인 대기·반려·재신청", () => {
  it("반려된 계정은 사유를 보고, 다시 신청하면 승인 대기 화면으로 돌아간다", async () => {
    const { harness } = renderApp("/signup/care");
    await fillSignup();
    submit();
    await screen.findByText("관리자 승인을 기다리는 중입니다");
    expect(harness.server.decideSignup(FAKE.loginId, { decision: "REJECT", reason: "소속 기관 확인 필요" })).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "새로 고침" }));
    expect(await screen.findByText("가입 신청이 반려되었습니다")).toBeTruthy();
    expect(screen.getByText("반려 사유: 소속 기관 확인 필요")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "승인되면 알림 받기" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "다시 신청" }));
    expect(await screen.findByRole("heading", { name: "다시 신청" })).toBeTruthy();
    // 이름·역할·기관은 채워져 있고 로그인 ID·비밀번호 칸은 없습니다. 전화번호와 동의는 다시 받습니다.
    expect((screen.getByLabelText("이름") as HTMLInputElement).value).toBe(FAKE.name);
    expect((screen.getByRole("radio", { name: "사회복지사" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("소속 기관") as HTMLSelectElement).value).toBe("40000000-0000-4000-8000-000000000001");
    expect(screen.queryByLabelText("로그인 ID")).toBeNull();
    expect(screen.queryByLabelText("비밀번호")).toBeNull();
    expect((screen.getByLabelText("전화번호") as HTMLInputElement).value).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "다시 신청" }));
    expect(await screen.findByText("전화번호를 입력해 주세요.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("전화번호"), { target: { value: FAKE.phone } });
    fireEvent.click(screen.getByRole("radio", { name: "생활지원사" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "서비스 이용 약관에 동의합니다." }));
    fireEvent.click(screen.getByRole("checkbox", { name: "개인정보 수집·이용에 동의합니다." }));
    fireEvent.click(screen.getByRole("button", { name: "다시 신청" }));

    expect(await screen.findByText("관리자 승인을 기다리는 중입니다")).toBeTruthy();
    expect(screen.getByText("다시 신청했습니다. 관리자 승인을 기다려 주세요.")).toBeTruthy();
    expect(screen.getByText("생활지원사")).toBeTruthy();
    expect(harness.server.requests.filter((r) => r.method === "POST" && r.path === "/users/me/reapplication")).toHaveLength(1);
  });

  it("고정 반려 계정(TEST-R01)으로 로그인하면 CM-030에서 사유가 보인다", async () => {
    renderApp("/");
    await logIn("TEST-R01");
    expect(await screen.findByText("반려 사유: 소속 기관을 확인할 수 없습니다.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "다시 신청" })).toBeTruthy();
  });

  it("새로 고침했는데 아직 승인 전이면 그대로 안내한다", async () => {
    renderApp("/");
    await logIn("TEST-P01");
    await screen.findByText("관리자 승인을 기다리는 중입니다");
    fireEvent.click(screen.getByRole("button", { name: "새로 고침" }));
    expect(await screen.findByText("아직 승인되지 않았습니다.")).toBeTruthy();
  });

  it("승인된 뒤 로그인하면 관리자가 확정한 역할의 홈이 열린다", async () => {
    const { harness } = renderApp("/signup/care");
    await fillSignup(); // 사회복지사로 신청
    submit();
    await screen.findByText("관리자 승인을 기다리는 중입니다");
    await logOut();
    // 관리자가 생활지원사로 확정해 승인합니다.
    expect(harness.server.decideSignup(FAKE.loginId, { decision: "APPROVE", role: "CARE_WORKER" })).toBe(true);
    await logIn(FAKE.loginId, FAKE.password);
    expect(await screen.findByRole("heading", { name: "홈" })).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "주 메뉴" })).toBeTruthy();
  });

  it("승인 대기 화면에서 새로 고침으로 승인을 확인하면 홈으로 간다", async () => {
    const { harness } = renderApp("/signup/care");
    await fillSignup();
    submit();
    await screen.findByText("관리자 승인을 기다리는 중입니다");
    harness.server.decideSignup(FAKE.loginId, { decision: "APPROVE", role: "CARE_WORKER" });
    fireEvent.click(screen.getByRole("button", { name: "새로 고침" }));
    expect(await screen.findByRole("heading", { name: "홈" })).toBeTruthy();
  });

  it("로그아웃하면 로그인 화면으로 간다", async () => {
    renderApp("/");
    await logIn("TEST-P01");
    await screen.findByText("관리자 승인을 기다리는 중입니다");
    await logOut();
    act(() => router.navigate!("/pending"));
    expect(await screen.findByRole("button", { name: "로그인" })).toBeTruthy();
  });
  // PR #475 검토 지적 1: 서버는 토큰의 역할이 DB 역할과 다르면 401 `AUTH_TOKEN_INVALID`를 줍니다(mock도 같음).
  it("관리자가 신청과 다른 역할로 승인해도 새로 고침이 토큰을 다시 받아 홈으로 간다", async () => {
    const { harness } = renderApp("/signup/care");
    await fillSignup(); // 사회복지사로 신청
    submit();
    await screen.findByText("관리자 승인을 기다리는 중입니다");
    harness.server.decideSignup(FAKE.loginId, { decision: "APPROVE", role: "CARE_WORKER" });
    const before = harness.server.requests.filter((r) => r.path === "/auth/tokens").length;
    fireEvent.click(screen.getByRole("button", { name: "새로 고침" }));
    expect(await screen.findByRole("heading", { name: "홈" })).toBeTruthy();
    expect(harness.server.requests.filter((r) => r.path === "/auth/tokens").length).toBe(before + 1);
  });

  it("새로 고침에서 토큰 갱신이 실패하면 로그인이 풀려 로그인 화면으로 간다", async () => {
    const { harness } = renderApp("/");
    await logIn("TEST-P01");
    await screen.findByText("관리자 승인을 기다리는 중입니다");
    harness.server.revokeRefreshTokens();
    fireEvent.click(screen.getByRole("button", { name: "새로 고침" }));
    expect(await screen.findByRole("button", { name: "로그인" })).toBeTruthy();
    expect(screen.queryByText("관리자 승인을 기다리는 중입니다")).toBeNull();
  });

  it("기다리는 동안 반려되면 새로 고침 뒤 '아직 승인되지 않았습니다'를 보이지 않는다", async () => {
    const { harness } = renderApp("/signup/care");
    await fillSignup();
    submit();
    await screen.findByText("관리자 승인을 기다리는 중입니다");
    harness.server.decideSignup(FAKE.loginId, { decision: "REJECT", reason: "소속 기관 확인 필요" });
    fireEvent.click(screen.getByRole("button", { name: "새로 고침" }));
    expect(await screen.findByText("가입 신청이 반려되었습니다")).toBeTruthy();
    expect(screen.queryByText("아직 승인되지 않았습니다.")).toBeNull();
  });

  it("새로 고침 중에는 로그아웃을 막는다", async () => {
    const base = createHarness();
    let hold: (() => void) | null = null;
    let holding = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/users/me") && hold === null && holding) await new Promise<void>((r) => (hold = r));
      return base.server.fetch(input, init);
    };
    renderApp("/", createHarness({ server: base.server, cookieJar: base.cookieJar, fetch: fetchImpl }));
    await logIn("TEST-P01");
    await screen.findByText("관리자 승인을 기다리는 중입니다");
    holding = true;
    fireEvent.click(screen.getByRole("button", { name: "새로 고침" }));
    await screen.findByRole("button", { name: "확인 중" });
    expect((screen.getByRole("button", { name: "로그아웃" }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(hold).not.toBeNull());
    holding = false;
    act(() => hold!());
    expect(await screen.findByText("아직 승인되지 않았습니다.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "로그아웃" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("다시 신청은 됐는데 상태 확인이 실패하면 접수됐다고 알린다", async () => {
    const base = createHarness();
    let offlineAfterReapply = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (offlineAfterReapply) throw new TypeError("offline");
      const res = await base.server.fetch(input, init);
      if (String(input).endsWith("/users/me/reapplication")) offlineAfterReapply = true;
      return res;
    };
    renderApp("/", createHarness({ server: base.server, cookieJar: base.cookieJar, fetch: fetchImpl }));
    await logIn("TEST-R01");
    fireEvent.click(await screen.findByRole("button", { name: "다시 신청" }));
    fireEvent.change(await screen.findByLabelText("전화번호"), { target: { value: FAKE.phone } });
    fireEvent.click(screen.getByRole("checkbox", { name: "서비스 이용 약관에 동의합니다." }));
    fireEvent.click(screen.getByRole("checkbox", { name: "개인정보 수집·이용에 동의합니다." }));
    fireEvent.click(screen.getByRole("button", { name: "다시 신청" }));
    expect(await screen.findByText("다시 신청은 접수됐습니다. 새로 고침을 눌러 확인해 주세요.")).toBeTruthy();
  });
});

describe("승인되면 알림 받기", () => {
  function renderButton(props: Parameters<typeof ApprovalAlertButton>[0], harness = createHarness()) {
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider services={harness.services}>
          <MemoryRouter>
            <ApprovalAlertButton {...props} />
          </MemoryRouter>
        </SessionProvider>
      </QueryClientProvider>,
    );
    return harness;
  }

  function fakePlugin(receive: "granted" | "denied" | "prompt", after: "granted" | "denied" = receive === "prompt" ? "granted" : receive) {
    const state = { receive };
    const calls = { request: 0, register: 0 };
    let listener: ((token: { value: string }) => void) | null = null;
    const plugin: PushPlugin = {
      checkPermissions: async () => ({ receive: state.receive }),
      requestPermissions: async () => {
        calls.request += 1;
        state.receive = after;
        return { receive: after };
      },
      register: async () => {
        calls.register += 1;
        listener?.({ value: "fake-fcm-token" });
      },
      addListener: async (_event, l) => {
        listener = l;
        return { remove: async () => void (listener = null) };
      },
    };
    return { plugin, calls };
  }

  it("PC 브라우저에서는 앱에서 받으라고 안내한다", async () => {
    renderButton({ platform: null });
    fireEvent.click(screen.getByRole("button", { name: "승인되면 알림 받기" }));
    expect(await screen.findByText(/PC 브라우저에서는 알림을 받을 수 없습니다/)).toBeTruthy();
  });

  it("폰에서는 권한을 요청하고 푸시 토큰을 등록한다", async () => {
    const { plugin, calls } = fakePlugin("prompt");
    const harness = renderButton({ platform: "ANDROID", loadPlugin: async () => plugin });
    fireEvent.click(screen.getByRole("button", { name: "승인되면 알림 받기" }));
    expect(await screen.findByText("승인되면 알림으로 알려 드립니다.")).toBeTruthy();
    expect(calls.request).toBe(1);
    expect(calls.register).toBe(1);
    expect(harness.server.requests.some((r) => r.method === "POST" && r.path === "/push-tokens")).toBe(true);
  });

  it("권한을 거부하면 설정에서 켜라고 안내하고 등록하지 않는다", async () => {
    const { plugin, calls } = fakePlugin("prompt", "denied");
    const harness = renderButton({ platform: "ANDROID", loadPlugin: async () => plugin });
    fireEvent.click(screen.getByRole("button", { name: "승인되면 알림 받기" }));
    expect(await screen.findByText(/알림 권한이 꺼져 있습니다/)).toBeTruthy();
    expect(calls.register).toBe(0);
    expect(harness.server.requests.some((r) => r.path === "/push-tokens")).toBe(false);
  });
});
