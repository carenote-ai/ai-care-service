// 이슈 #83 완료 조건을 화면에서 확인합니다 (mock 서버 연결).
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { act } from "@testing-library/react";
import { createHarness, renderApp, router } from "./testing/renderApp.js";

afterEach(cleanup);

async function logIn(loginId: string, password = "x") {
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: password } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
}

const tabs = () => within(screen.getByRole("navigation", { name: "주 메뉴" }));

describe("CM-001 시작과 CM-010 로그인", () => {
  it("저장된 세션이 없으면 로그인 화면으로 간다", async () => {
    renderApp("/");
    expect(await screen.findByRole("button", { name: "로그인" })).toBeTruthy();
    expect(screen.getByText("비밀번호를 잊었으면 기관 관리자에게 문의하세요.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "담당자 가입" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "보호자 가입(초대 코드)" })).toBeTruthy();
  });

  it("생활지원사 계정으로 로그인하면 CW-010 홈이 열린다", async () => {
    renderApp("/");
    await logIn("TEST-S01");
    expect(await screen.findByRole("heading", { name: "홈" })).toBeTruthy();
    expect(await screen.findByText("홍○○")).toBeTruthy();
    // PC 브라우저 홈에는 "앱에서만 받습니다" 안내를 두지 않습니다(부록 B 389번).
    expect(screen.queryByText("긴급 알림은 앱에서만 받습니다.")).toBeNull();
  });

  it("틀린 ID는 ID·비밀번호 구분 없이 같은 문구", async () => {
    renderApp("/");
    await logIn("NOBODY");
    expect(await screen.findByText("로그인 ID 또는 비밀번호가 맞지 않습니다.")).toBeTruthy();
    // 오류가 붙은 칸(비밀번호)으로 초점이 가서 화면 읽기 도구가 오류를 읽습니다.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("비밀번호")));
  });

  it("빈 칸은 그 칸 아래에 안내 문구를 보인다", async () => {
    renderApp("/");
    await logIn("TEST-S01", "");
    expect(await screen.findByText("비밀번호를 입력해 주세요.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    // 첫 오류 칸으로 초점이 가고, 그 칸이 오류 문구와 이어져 있습니다.
    const field = screen.getByLabelText("비밀번호");
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(document.getElementById(field.getAttribute("aria-describedby")!.split(" ")[0]!)?.textContent).toBe("비밀번호를 입력해 주세요.");
  });

  it("두 칸이 모두 비면 첫 칸(로그인 ID)으로 초점이 간다", async () => {
    renderApp("/");
    await logIn("", "");
    expect(await screen.findByText("로그인 ID를 입력해 주세요.")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("로그인 ID")));
  });

  it("잠긴 계정은 남은 시간을 보인다", async () => {
    renderApp("/");
    await logIn("TEST-L01");
    expect(await screen.findByText("로그인 시도가 많아 잠겼습니다. 2분 뒤에 다시 시도해 주세요.")).toBeTruthy();
  });

  it("ADMIN 계정은 홈에 들어가지 못하고 관리자 웹 안내가 보인다", async () => {
    renderApp("/");
    await logIn("TEST-A01");
    expect(await screen.findByText("관리자는 관리자 웹을 사용합니다.")).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "주 메뉴" })).toBeNull();
  });

  it("SUSPENDED 계정은 홈에 들어가지 못하고 정지 안내가 보인다", async () => {
    renderApp("/");
    await logIn("TEST-X01");
    expect(await screen.findByText("정지된 계정입니다. 기관 관리자에게 문의하세요.")).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "주 메뉴" })).toBeNull();
  });

  it("서버가 계정을 통과시켰는데 내 정보가 ADMIN·SUSPENDED이면 앱이 막고 로그아웃한다", async () => {
    // 서버가 clientType 검사를 놓친 경우를 흉내: 로그인은 통과시키고 내 정보만 관리자로 돌려줍니다.
    const base = createHarness();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/auth/sessions")) {
        const body = JSON.parse(String(init?.body)) as { loginId: string };
        return base.server.fetch(input, { ...init, body: JSON.stringify({ ...body, loginId: "TEST-S01" }) });
      }
      if (url.endsWith("/users/me")) {
        const res = await base.server.fetch(input, init);
        const json = (await res.json()) as { data: object };
        return new Response(JSON.stringify({ ...json, data: { ...json.data, role: "ADMIN" } }), { status: 200 });
      }
      return base.server.fetch(input, init);
    };
    renderApp("/", createHarness({ server: base.server, fetch: fetchImpl }));
    await logIn("TEST-S01");
    expect(await screen.findByText("관리자는 관리자 웹을 사용합니다.")).toBeTruthy();
  });

  it("승인 대기 계정은 CM-030만 본다(메뉴 없음, 다른 화면으로 가도 CM-030)", async () => {
    renderApp("/");
    await logIn("TEST-P01");
    expect(await screen.findByText("관리자 승인을 기다리는 중입니다")).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "주 메뉴" })).toBeNull();
  });

  it("임시 비밀번호 계정은 홈보다 CM-011이 먼저", async () => {
    renderApp("/");
    await logIn("TEST-M01");
    expect(await screen.findByRole("heading", { name: "새 비밀번호 설정" })).toBeTruthy();
  });

  it("임시 비밀번호 계정은 다른 화면으로 가려 해도 CM-011로 돌아온다", async () => {
    renderApp("/");
    await logIn("TEST-M01");
    await screen.findByRole("heading", { name: "새 비밀번호 설정" });
    // 자리 화면에는 메뉴가 없어 주소로만 갈 수 있습니다. 같은 세션에서 홈 경로를 직접 엽니다.
    act(() => router.navigate!("/cw"));
    await screen.findByRole("heading", { name: "새 비밀번호 설정" });
    expect(screen.queryByRole("heading", { name: "홈" })).toBeNull();
    expect(await screen.findByRole("heading", { name: "새 비밀번호 설정" })).toBeTruthy();
  });

  it("CM-011: 안내 문구와 세 칸이 보이고, 규칙·확인 불일치·같은 값은 칸 아래에 안내하며 서버에 보내지 않는다", async () => {
    const harness = createHarness();
    renderApp("/", harness);
    await logIn("TEST-M01");
    await screen.findByRole("heading", { name: "새 비밀번호 설정" });
    expect(screen.getByText("임시 비밀번호로 로그인했습니다. 새 비밀번호를 정해 주세요")).toBeTruthy();
    const submit = () => fireEvent.click(screen.getByRole("button", { name: "변경하고 계속" }));
    const fill = (current: string, next: string, confirm: string) => {
      fireEvent.change(screen.getByLabelText("임시 비밀번호"), { target: { value: current } });
      fireEvent.change(screen.getByLabelText("새 비밀번호"), { target: { value: next } });
      fireEvent.change(screen.getByLabelText("새 비밀번호 확인"), { target: { value: confirm } });
      submit();
    };
    fill("Temp12345", "abc", "abc");
    expect(await screen.findByText("8자 이상, 영문과 숫자를 모두 포함해야 합니다.", { selector: "[id$=error]" })).toBeTruthy();
    fill("Temp12345", "Newpass123", "Newpass124");
    expect(await screen.findByText("새 비밀번호와 같게 입력해 주세요.")).toBeTruthy();
    fill("Temp12345", "Temp12345", "Temp12345");
    expect(await screen.findByText("임시 비밀번호와 다른 비밀번호를 정해 주세요.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "새 비밀번호 설정" })).toBeTruthy();
  });

  it("CM-011: 틀린 임시 비밀번호는 칸 아래 오류로 보이고 로그인이 풀리지 않는다", async () => {
    renderApp("/");
    await logIn("TEST-M01");
    await screen.findByRole("heading", { name: "새 비밀번호 설정" });
    fireEvent.change(screen.getByLabelText("임시 비밀번호"), { target: { value: "Wrong12345" } });
    fireEvent.change(screen.getByLabelText("새 비밀번호"), { target: { value: "Newpass123" } });
    fireEvent.change(screen.getByLabelText("새 비밀번호 확인"), { target: { value: "Newpass123" } });
    fireEvent.click(screen.getByRole("button", { name: "변경하고 계속" }));
    expect(await screen.findByText("임시 비밀번호가 맞지 않습니다.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "새 비밀번호 설정" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "로그인" })).toBeNull();
  });

  it("CM-011: 새 비밀번호를 저장하면 홈(또는 권한 설정)으로 가고 다시 CM-011이 열리지 않는다", async () => {
    renderApp("/");
    await logIn("TEST-M01");
    await screen.findByRole("heading", { name: "새 비밀번호 설정" });
    fireEvent.change(screen.getByLabelText("임시 비밀번호"), { target: { value: "Temp12345" } });
    fireEvent.change(screen.getByLabelText("새 비밀번호"), { target: { value: "Newpass123" } });
    fireEvent.change(screen.getByLabelText("새 비밀번호 확인"), { target: { value: "Newpass123" } });
    fireEvent.click(screen.getByRole("button", { name: "변경하고 계속" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "새 비밀번호 설정" })).toBeNull());
    // 이제 다른 화면으로 가도 CM-011이 아니다.
    act(() => router.navigate!("/cw"));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "새 비밀번호 설정" })).toBeNull());
  });

  it("앱을 열 때 세션 확인이 끝나기 전에는 로그인 주소로 와도 로그인 폼을 보이지 않는다", async () => {
    let release: (() => void) | null = null;
    const base = createHarness();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/auth/tokens") && !release) {
        await new Promise<void>((resolve) => (release = resolve));
      }
      return base.server.fetch(input, init);
    };
    renderApp("/login", createHarness({ server: base.server, fetch: fetchImpl }));
    expect(await screen.findByText("불러오는 중입니다.")).toBeTruthy();
    expect(screen.queryByLabelText("로그인 ID")).toBeNull();
    await waitFor(() => expect(release).not.toBeNull());
    act(() => release!());
    expect(await screen.findByLabelText("로그인 ID")).toBeTruthy();
  });

  it("막힌 안내는 다시 로그인을 시도하면 지워진다", async () => {
    renderApp("/");
    await logIn("TEST-A01");
    expect(await screen.findByText("관리자는 관리자 웹을 사용합니다.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("로그인 ID"), { target: { value: "TEST-S02" } });
    fireEvent.click(screen.getByRole("button", { name: "로그인" }));
    await screen.findByRole("heading", { name: "홈" });
    expect(screen.queryByText("관리자는 관리자 웹을 사용합니다.")).toBeNull();
  });
});

describe("역할별 홈과 메뉴", () => {
  it.each([
    ["TEST-S01", "홈", ["홈", "안부확인", "사건", "3알림", "내 정보"]],
    ["TEST-W01", "대시보드", ["대시보드", "보고서", "사건", "3알림", "내 정보"]],
    ["TEST-G01", "보호자 홈", ["홈", "보고서", "3알림", "내 정보"]],
  ])("%s는 %s 홈과 자기 메뉴를 본다", async (loginId, heading, labels) => {
    renderApp("/");
    await logIn(loginId);
    expect(await screen.findByRole("heading", { name: heading })).toBeTruthy();
    // 알림 탭에는 읽지 않은 알림 수(홈 요약)가 붙는다(#180). 요약이 오기 전에는 수 없이 보인다.
    await waitFor(() => expect(tabs().getAllByRole("button").map((b) => b.textContent)).toEqual(labels));
    expect(tabs().getByRole("button", { name: "알림, 읽지 않은 알림 3건" })).toBeTruthy();
    // 통계는 PC 왼쪽 메뉴에만 있다
    expect(tabs().queryByText("통계")).toBeNull();
  });

  it("메뉴를 누르면 그 화면으로 간다", async () => {
    renderApp("/");
    await logIn("TEST-S01");
    await screen.findByRole("heading", { name: "홈" });
    fireEvent.click(tabs().getByRole("button", { name: "내 정보" }));
    expect(await screen.findByRole("heading", { name: "내 정보" })).toBeTruthy();
  });
});

describe("CW-010 생활지원사 홈", () => {
  it("대상자 목록에 가린 이름·상태 배지(색+글자)·안부확인 여부가 보인다", async () => {
    renderApp("/");
    await logIn("TEST-S01");
    expect(await screen.findByText("홍○○")).toBeTruthy();
    // 이○○는 기기가 끊겨 주의입니다(서버 규칙, #161에서 mock을 맞춤).
    expect(screen.getAllByText("정상").length).toBe(1);
    expect(screen.getAllByText("주의").length).toBe(2);
    expect(screen.getByText("오늘 안부확인을 마쳤습니다")).toBeTruthy();
    // "완료" 칩은 글 줄과 겹쳐 뺐습니다(12/22). 완료 여부는 위 글 줄로 봅니다.
    expect(screen.queryByText("완료")).toBeNull();
    expect(screen.getAllByText("오늘 안부확인이 아직 없습니다").length).toBe(2);
    expect(screen.getByText("안부확인 1/3")).toBeTruthy();
    // 마친 대상자도 "입력" 버튼은 남습니다(명세 CW-010 4번).
    expect(screen.getAllByRole("button", { name: /안부확인 입력$/ }).length).toBe(4);
    expect(screen.getByRole("link", { name: /보완 요청/ }).textContent).toBe("보완 요청1건");
    expect(screen.getByRole("link", { name: /추출 확인/ }).textContent).toBe("추출 확인2건");
  });

  it("목록은 불러오는 중 → 불러오지 못함(다시 시도) → 항목 상태를 차례로 보인다", async () => {
    let calls = 0;
    const base = createHarness();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/recipients") && ++calls === 1) {
        return new Response(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "m", details: null, traceId: "t" } }), { status: 500 });
      }
      return base.server.fetch(input, init);
    };
    renderApp("/", createHarness({ server: base.server, fetch: fetchImpl }));
    await logIn("TEST-S01");
    expect(await screen.findByText("불러오지 못했습니다.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
    expect(await screen.findByText("홍○○")).toBeTruthy();
  });

  it("403이면 '이 내용을 볼 수 없습니다'와 홈으로 버튼", async () => {
    const base = createHarness();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/recipients")) {
        return new Response(JSON.stringify({ error: { code: "RECIPIENT_NOT_ASSIGNED", message: "m", details: null, traceId: "t" } }), { status: 403 });
      }
      return base.server.fetch(input, init);
    };
    renderApp("/", createHarness({ server: base.server, fetch: fetchImpl }));
    await logIn("TEST-S01");
    expect(await screen.findByText("이 내용을 볼 수 없습니다")).toBeTruthy();
    expect(screen.getByRole("button", { name: "홈으로" })).toBeTruthy();
  });

  it("배정된 대상자가 없으면 안내 문구", async () => {
    const base = createHarness();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/recipients")) return new Response(JSON.stringify({ data: [], meta: { traceId: "t" } }), { status: 200 });
      return base.server.fetch(input, init);
    };
    renderApp("/", createHarness({ server: base.server, fetch: fetchImpl }));
    await logIn("TEST-S01");
    expect(await screen.findByText("배정된 대상자가 없습니다. 관리자에게 문의하세요.")).toBeTruthy();
  });
});

describe("세션 유지", () => {
  it("PC 브라우저에서 새로 고침해도 로그인 상태가 유지된다(쿠키로 갱신)", async () => {
    const first = renderApp("/");
    await logIn("TEST-S01");
    await screen.findByRole("heading", { name: "홈" });
    first.unmount();
    // 새로 고침: 앱은 새로 뜨고(접근 토큰 없음) 같은 서버·쿠키만 남음
    renderApp("/me", createHarness({ cookieJar: first.harness.cookieJar, server: first.harness.server }));
    expect(await screen.findByRole("heading", { name: "내 정보" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "로그인" })).toBeNull();
  });

  it("접근 토큰이 끝난 뒤 화면을 조작해도 다시 로그인하지 않는다", async () => {
    const { harness } = renderApp("/");
    await logIn("TEST-S01");
    await screen.findByText("홍○○");
    harness.server.expireAccessTokens();
    fireEvent.click(tabs().getByRole("button", { name: "내 정보" }));
    expect(await screen.findByRole("heading", { name: "내 정보" })).toBeTruthy();
    fireEvent.click(tabs().getByRole("button", { name: "홈" }));
    // 홈의 목록을 다시 받아도(갱신 뒤) 로그인 화면으로 가지 않고 목록이 보인다
    expect(await screen.findByText("홍○○")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "로그인" })).toBeNull();
  });

  it("갱신까지 실패하면 로그인 화면으로 가고, 다시 로그인하면 원래 화면으로 돌아온다", async () => {
    const { harness } = renderApp("/");
    await logIn("TEST-S01");
    await screen.findByText("홍○○");
    fireEvent.click(tabs().getByRole("button", { name: "내 정보" }));
    await screen.findByRole("heading", { name: "내 정보" });
    harness.server.expireAccessTokens();
    harness.server.revokeRefreshTokens();
    // 홈 탭을 눌러 요청이 나가게 하면 로그인이 풀립니다. 내 정보 화면에서 풀리게 하려고 요청을 직접 보냅니다.
    await harness.services.api.getMe().catch(() => {});
    expect(await screen.findByRole("button", { name: "로그인" })).toBeTruthy();
    await logIn("TEST-S01");
    expect(await screen.findByRole("heading", { name: "내 정보" })).toBeTruthy();
  });
});

describe("CM-060 내 정보와 로그아웃", () => {
  it("이름·역할·소속 기관·앱 버전·로그아웃이 보인다", async () => {
    renderApp("/");
    await logIn("TEST-S02");
    await screen.findByRole("heading", { name: "홈" });
    fireEvent.click(tabs().getByRole("button", { name: "내 정보" }));
    await screen.findByRole("heading", { name: "내 정보" });
    for (const text of ["이름", "이○○", "역할", "생활지원사", "소속 기관", "시범 기관", "앱 버전"]) {
      expect(screen.getAllByText(text).length).toBeGreaterThan(0);
    }
    expect(screen.getByRole("button", { name: "로그아웃" })).toBeTruthy();
  });

  it("1·2차 배정 담당자는 확인 창을 먼저 거치고, 취소하면 로그인 상태가 이어진다", async () => {
    renderApp("/");
    await logIn("TEST-S01");
    await screen.findByRole("heading", { name: "홈" });
    fireEvent.click(tabs().getByRole("button", { name: "내 정보" }));
    await screen.findByRole("heading", { name: "내 정보" });
    fireEvent.click(screen.getByRole("button", { name: "로그아웃" }));
    const dialog = await screen.findByRole("dialog", { name: "로그아웃" });
    expect(within(dialog).getByText("로그아웃하면 긴급 알림을 받을 수 없습니다.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("heading", { name: "내 정보" })).toBeTruthy();
  });

  it("확인 창에서 로그아웃을 누르면 로그인 화면으로 가고 같은 쿠키로 다시 이어지지 않는다", async () => {
    const { harness } = renderApp("/");
    await logIn("TEST-S01");
    await screen.findByRole("heading", { name: "홈" });
    fireEvent.click(tabs().getByRole("button", { name: "내 정보" }));
    await screen.findByRole("heading", { name: "내 정보" });
    fireEvent.click(screen.getByRole("button", { name: "로그아웃" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "로그아웃" }));
    expect(await screen.findByRole("button", { name: "로그인" })).toBeTruthy();
    expect(harness.cookieJar.get()).toBeNull();
  });

  it("로그아웃한 뒤 다른 계정으로 로그인하면 앞 계정이 받은 목록을 보이지 않는다", async () => {
    // 같은 기기를 두 사람이 쓰는 경우: 뒤 사람의 목록 요청이 끝나기 전에 앞 사람의 대상자 이름이 보이면 안 됩니다.
    let hold = false;
    const base = createHarness();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (hold && url.includes("/recipients")) return new Promise<Response>(() => {});
      return base.server.fetch(input, init);
    };
    renderApp("/", createHarness({ server: base.server, fetch: fetchImpl }));
    await logIn("TEST-S02");
    await screen.findByText("홍○○");
    fireEvent.click(tabs().getByRole("button", { name: "내 정보" }));
    await screen.findByRole("heading", { name: "내 정보" });
    fireEvent.click(screen.getByRole("button", { name: "로그아웃" }));
    await screen.findByRole("button", { name: "로그인" });

    hold = true;
    await logIn("TEST-S01");
    await screen.findByRole("heading", { name: "홈" });
    expect(await screen.findByText("불러오는 중입니다.")).toBeTruthy();
    expect(screen.queryByText("홍○○")).toBeNull();
  });

  it("직접 로그아웃한 뒤 다시 로그인하면 로그아웃한 화면이 아니라 홈으로 간다", async () => {
    renderApp("/");
    await logIn("TEST-S02");
    await screen.findByRole("heading", { name: "홈" });
    fireEvent.click(tabs().getByRole("button", { name: "내 정보" }));
    await screen.findByRole("heading", { name: "내 정보" });
    fireEvent.click(screen.getByRole("button", { name: "로그아웃" }));
    await screen.findByRole("button", { name: "로그인" });
    await logIn("TEST-W01");
    expect(await screen.findByRole("heading", { name: "대시보드" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "내 정보" })).toBeNull();
  });

  it("로그인이 풀린 뒤 다른 계정으로 로그인해도 앞 계정이 받은 목록을 보이지 않는다", async () => {
    let hold = false;
    const base = createHarness();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (hold && url.includes("/recipients")) return new Promise<Response>(() => {});
      return base.server.fetch(input, init);
    };
    const { harness } = renderApp("/", createHarness({ server: base.server, fetch: fetchImpl }));
    await logIn("TEST-S02");
    await screen.findByText("홍○○");
    base.server.expireAccessTokens();
    base.server.revokeRefreshTokens();
    await harness.services.api.getMe().catch(() => {});
    await screen.findByRole("button", { name: "로그인" });

    hold = true;
    await logIn("TEST-S01");
    await screen.findByRole("heading", { name: "홈" });
    expect(await screen.findByText("불러오는 중입니다.")).toBeTruthy();
    expect(screen.queryByText("홍○○")).toBeNull();
  });

  it("배정되지 않은 계정은 확인 창 없이 바로 로그아웃한다", async () => {
    renderApp("/");
    await logIn("TEST-S02");
    await screen.findByRole("heading", { name: "홈" });
    fireEvent.click(tabs().getByRole("button", { name: "내 정보" }));
    await screen.findByRole("heading", { name: "내 정보" });
    fireEvent.click(screen.getByRole("button", { name: "로그아웃" }));
    expect(await screen.findByRole("button", { name: "로그인" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("서버 연결", () => {
  it("앱을 열 때 서버에 닿지 못하면 다시 시도를 보이고, 로그인 화면으로 보내지 않는다", async () => {
    let online = false;
    const base = createHarness();
    const fetchImpl: typeof fetch = async (input, init) => {
      if (!online) throw new TypeError("offline");
      return base.server.fetch(input, init);
    };
    renderApp("/", createHarness({ server: base.server, fetch: fetchImpl }));
    expect(await screen.findByText("서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.")).toBeTruthy();
    online = true;
    fireEvent.click(screen.getAllByRole("button", { name: "다시 시도" })[0]!);
    expect(await screen.findByRole("button", { name: "로그인" })).toBeTruthy();
  });
});
