// 이슈 #84 완료 조건을 화면 흐름으로 확인합니다(가짜 서버, `src/testing/fakeServer.ts`).
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { createServices } from "./services";
import { SessionProvider } from "./session/SessionProvider";
import { FakeServer, TEST_PASSWORD } from "./testing/fakeServer";

/** 새 페이지를 연 것과 같습니다: 메모리의 접근 토큰은 없고, 가짜 서버의 쿠키만 남습니다. */
function openPage(server: FakeServer, path = "/") {
  const services = createServices(server.fetch, "/api/v1");
  render(
    <MemoryRouter initialEntries={[path]}>
      <SessionProvider services={services}>
        <App />
      </SessionProvider>
    </MemoryRouter>,
  );
  return services;
}

async function submitLogin(loginId: string) {
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: TEST_PASSWORD } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
}

let setItem: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setItem = vi.spyOn(Storage.prototype, "setItem");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AD-001 관리자 로그인", () => {
  it("관리자가 아닌 계정은 거부되고 안내 문구가 보인다 (완료 조건 1)", async () => {
    const server = new FakeServer();
    openPage(server, "/login");
    await submitLogin("TEST-S01");
    expect(await screen.findByText("관리자 계정만 사용할 수 있습니다.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "개요" })).toBeNull();
    expect(server.hasCookie).toBe(false);
  });

  it("로그인 요청은 ADMIN_WEB·COOKIE이고, 모든 요청에 X-Requested-With: carenote-web이 실린다", async () => {
    const server = new FakeServer();
    openPage(server, "/login");
    await submitLogin("TEST-A01");
    await screen.findByRole("heading", { name: "개요" });
    const login = server.requests.find((r) => r.path === "/auth/sessions");
    expect(login?.body).toMatchObject({ loginId: "TEST-A01", clientType: "ADMIN_WEB", tokenDelivery: "COOKIE" });
    expect(server.requests.every((r) => r.headers["x-requested-with"] === "carenote-web")).toBe(true);
  });

  it("로그인한 뒤 새로 고침해도 쿠키로 세션을 이어 개요가 보인다 (완료 조건 2)", async () => {
    const server = new FakeServer();
    openPage(server, "/login");
    await submitLogin("TEST-A01");
    await screen.findByRole("heading", { name: "개요" });
    cleanup();

    const before = server.requests.length;
    openPage(server, "/");
    expect(await screen.findByRole("heading", { name: "개요" })).toBeTruthy();
    expect(await screen.findByText("가상대상자01")).toBeTruthy();
    const after = server.requests.slice(before).map((r) => `${r.method} ${r.path}`);
    expect(after[0]).toBe("POST /auth/tokens");
    expect(after).not.toContain("POST /auth/sessions");
  });

  it("접근 토큰과 갱신 토큰이 localStorage·sessionStorage에 없다 (완료 조건 3)", async () => {
    const server = new FakeServer();
    openPage(server, "/login");
    await submitLogin("TEST-A01");
    await screen.findByText("가상대상자01");
    cleanup();
    openPage(server, "/");
    await screen.findByText("가상대상자01");

    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain("refresh");
  });

  it("로그아웃 뒤 보호 화면 주소를 직접 넣으면 AD-001로 간다 (완료 조건 4)", async () => {
    const server = new FakeServer();
    openPage(server, "/login");
    await submitLogin("TEST-A01");
    await screen.findByRole("heading", { name: "개요" });

    fireEvent.click(screen.getByRole("button", { name: "로그아웃" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent === "로그아웃")!);
    expect(await screen.findByRole("form", { name: "관리자 로그인" })).toBeTruthy();
    expect(server.hasCookie).toBe(false);
    cleanup();

    openPage(server, "/");
    expect(await screen.findByRole("form", { name: "관리자 로그인" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "개요" })).toBeNull();
  });

  it("로그인하지 않고 보호 화면을 열면 AD-001로 가고, 로그인하면 그 화면으로 돌아온다", async () => {
    const server = new FakeServer();
    openPage(server, "/");
    expect(await screen.findByRole("form", { name: "관리자 로그인" })).toBeTruthy();
    await submitLogin("TEST-A01");
    expect(await screen.findByRole("heading", { name: "개요" })).toBeTruthy();
  });

  it("쿠키로 이은 세션이 관리자가 아니면 서버 로그아웃 없이 메모리 토큰만 버리고 AD-001로 간다", async () => {
    // 로컬에서 같은 브라우저로 care-app(5173)과 admin-web(5174)을 열면 쿠키를 함께 씁니다. 담당자의 갱신 토큰을 폐기하면 안 됩니다.
    const server = new FakeServer();
    server.signInFromOtherApp("TEST-S01");
    const services = openPage(server, "/");
    expect(await screen.findByRole("form", { name: "관리자 로그인" })).toBeTruthy();
    expect(screen.getByText("관리자 계정만 사용할 수 있습니다.")).toBeTruthy();
    expect(server.requests.some((r) => r.method === "DELETE" && r.path === "/auth/sessions/current")).toBe(false);
    expect(services.session.getAccessToken()).toBeNull();
    expect(server.hasCookie).toBe(true);
    expect(screen.queryByRole("heading", { name: "개요" })).toBeNull();
  });

  it("로그인이 만료돼 온 뒤 다시 시도하다 틀리면 만료 안내는 지우고 틀렸다는 안내만 보인다", async () => {
    const server = new FakeServer();
    const services = openPage(server, "/login");
    await screen.findByRole("form", { name: "관리자 로그인" });
    act(() => services.session.handleSessionLost());
    expect(await screen.findByText("로그인이 만료됐습니다. 다시 로그인해 주세요.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("로그인 ID"), { target: { value: "TEST-A01" } });
    fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: `${TEST_PASSWORD}-wrong` } });
    fireEvent.click(screen.getByRole("button", { name: "로그인" }));
    expect(await screen.findByText("로그인 ID 또는 비밀번호가 맞지 않습니다.")).toBeTruthy();
    expect(screen.queryByText("로그인이 만료됐습니다. 다시 로그인해 주세요.")).toBeNull();
  });

  it("접근 토큰이 만료되면 쿠키로 한 번 갱신하고 원래 요청을 다시 보낸다", async () => {
    const server = new FakeServer();
    openPage(server, "/login");
    await submitLogin("TEST-A01");
    await screen.findByRole("heading", { name: "개요" });
    cleanup();

    server.expireNextAccess = true;
    const before = server.requests.length;
    openPage(server, "/");
    expect(await screen.findByText("가상대상자01")).toBeTruthy();
    const calls = server.requests.slice(before).map((r) => `${r.method} ${r.path}`);
    expect(calls.filter((c) => c === "POST /auth/tokens")).toHaveLength(2);
    expect(calls.filter((c) => c === "GET /users/me")).toHaveLength(2);
  });
});

describe("AD-010 개요(축소판)", () => {
  it("내 정보와 대상자 목록을 보이고, 상태는 글자 배지로 보인다", async () => {
    const server = new FakeServer();
    openPage(server, "/login");
    await submitLogin("TEST-A01");
    expect(await screen.findByText("가상대상자01")).toBeTruthy();
    expect(screen.getByText("운영 중")).toBeTruthy();
    expect(screen.getByText("2026년 12월 1일")).toBeTruthy();
    expect(screen.getAllByText("관리자").length).toBeGreaterThan(0);
  });

  it("대상자가 없으면 '항목 없음' 상태를 보인다", async () => {
    const server = new FakeServer();
    server.recipients = [];
    openPage(server, "/login");
    await submitLogin("TEST-A01");
    expect(await screen.findByText("등록된 대상자가 없습니다.")).toBeTruthy();
  });
});
