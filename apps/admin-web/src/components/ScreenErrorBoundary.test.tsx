// 이슈 #1008 완료 조건: 화면 지연 로드가 실패하거나 화면이 오류를 던져도 메뉴가 남고 오류 안내와 "다시 시도"가 보인다.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { lazy, type ComponentType } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServices } from "../services";
import { SessionProvider } from "../session/SessionProvider";
import { FakeServer } from "../testing/fakeServer";
import { AdminLayout } from "./AdminLayout";
import { isScreenLoadError, ScreenErrorBoundary } from "./ScreenErrorBoundary";

const LOAD_FAILED = "Failed to fetch dynamically imported module: https://admin.example.test/assets/Screen-abc123.js";

/** `broken.on`이 켜져 있는 동안 던지는 화면 */
function switchableScreen(): { Screen: ComponentType; broken: { on: boolean } } {
  const broken = { on: true };
  function Screen() {
    if (broken.on) throw new Error("렌더링 오류");
    return <p>화면이 그려졌습니다</p>;
  }
  return { Screen, broken };
}

/** 관리자로 로그인된 브라우저에서 관리자 틀 아래의 `/broken`을 엽니다. `/fine`은 멀쩡한 화면입니다. */
function openLayout(Broken: ComponentType) {
  const server = new FakeServer();
  server.signInFromOtherApp("TEST-A01");
  render(
    <MemoryRouter initialEntries={["/broken"]}>
      <SessionProvider services={createServices(server.fetch, "/api/v1")}>
        <Routes>
          <Route element={<AdminLayout />}>
            <Route path="/broken" element={<Broken />} />
            <Route path="/" element={<p>멀쩡한 화면</p>} />
          </Route>
        </Routes>
      </SessionProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  // 오류 경계가 잡은 오류도 React가 콘솔에 남깁니다. 시험 출력이 지저분하지 않게 막습니다.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("관리자 틀의 오류 경계", () => {
  it("화면 파일을 받지 못해도 메뉴가 남고, 그 자리에 오류 안내와 '다시 시도'가 보인다", async () => {
    openLayout(lazy(() => Promise.reject(new TypeError(LOAD_FAILED))));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("화면을 불러오지 못했습니다.")).toBeTruthy();
    expect(within(alert).getByRole("button", { name: "다시 시도" })).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "관리자 메뉴" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "로그아웃" })).toBeTruthy();
    // 안내에 오류 내용(파일 주소 등)은 넣지 않습니다.
    expect(alert.textContent).not.toContain("Failed to fetch");
  });

  it("화면이 오류를 던져도 메뉴가 남고, '다시 시도'로 그 화면을 다시 그린다", async () => {
    const { Screen, broken } = switchableScreen();
    openLayout(Screen);
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("화면을 불러오지 못했습니다.")).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "관리자 메뉴" })).toBeTruthy();
    broken.on = false;
    fireEvent.click(within(alert).getByRole("button", { name: "다시 시도" }));
    expect(await screen.findByText("화면이 그려졌습니다")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("메뉴로 다른 주소로 가면 오류 안내가 풀리고 그 화면이 보인다", async () => {
    openLayout(switchableScreen().Screen);
    await screen.findByRole("alert");
    fireEvent.click(within(screen.getByRole("navigation", { name: "관리자 메뉴" })).getByRole("link", { name: "개요" }));
    expect(await screen.findByText("멀쩡한 화면")).toBeTruthy();
    expect(screen.queryByText("화면을 불러오지 못했습니다.")).toBeNull();
  });
});

describe("ScreenErrorBoundary", () => {
  it("화면 파일을 받지 못한 오류면 '다시 시도'가 페이지를 새로 고친다", async () => {
    const reload = vi.fn();
    const Broken = lazy(() => Promise.reject(new TypeError(LOAD_FAILED)));
    render(
      <ScreenErrorBoundary resetKey="/broken" reload={reload}>
        <Broken />
      </ScreenErrorBoundary>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "다시 시도" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("화면 파일 오류를 브라우저마다의 문구로 알아본다", () => {
    expect(isScreenLoadError(new TypeError(LOAD_FAILED))).toBe(true);
    expect(isScreenLoadError(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isScreenLoadError(new TypeError("error loading dynamically imported module: /x.js"))).toBe(true);
    expect(isScreenLoadError(new Error("렌더링 오류"))).toBe(false);
    expect(isScreenLoadError("문자열")).toBe(false);
  });
});
