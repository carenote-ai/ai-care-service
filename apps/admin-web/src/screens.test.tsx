// 이슈 #438 완료 조건: 관리자 화면 경로·보호·"준비 중"·메뉴를 연결 표(`screens.tsx`)로 확인합니다.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "./App";
import { ROUTES } from "./routes";
import routesSource from "./routes.ts?raw";
import { HIDE_UNREADY_MENU, MENU, SCREENS } from "./screens";
import { createServices } from "./services";
import { SessionProvider } from "./session/SessionProvider";
import { error, FakeServer, json, TEST_PASSWORD } from "./testing/fakeServer";

/** 명세 05장 9의 관리자 화면 ID 18개 */
const SPEC_SCREEN_IDS = [
  "AD-001", "AD-002", "AD-010", "AD-020", "AD-021", "AD-030", "AD-040", "AD-041", "AD-042",
  "AD-043", "AD-050", "AD-060", "AD-061", "AD-062", "AD-063", "AD-070", "AD-080", "AD-090",
];

/** 명세 05장 1의 관리자 메뉴 13개(순서·이름 그대로) */
const SPEC_MENU = [
  "개요", "가입 승인", "사용자", "기관", "대상자", "기기", "사건 모니터", "모의 119", "발송 실패", "보고서 조회", "감사 로그", "설정", "검증용 영상",
];

/** `/recipients/:recipientId` 같은 주소의 매개변수를 채워 실제로 열 수 있는 주소로 만듭니다. */
function concrete(path: string): string {
  return path.replace(/:\w+/g, "r1");
}

function openPage(server: FakeServer, path: string) {
  const services = createServices(server.fetch, "/api/v1");
  render(
    <MemoryRouter initialEntries={[path]}>
      <SessionProvider services={services}>
        <App />
      </SessionProvider>
    </MemoryRouter>,
  );
}

afterEach(cleanup);

describe("routes.ts", () => {
  it.each(SPEC_SCREEN_IDS)("%s 가 주석(ID)과 함께 있다", (id) => {
    expect(routesSource).toContain(`\`${id}\``);
  });

  it("모든 경로가 서로 다르다", () => {
    const paths = Object.values(ROUTES);
    expect(new Set(paths).size).toBe(paths.length);
  });
});

describe("화면 연결 표와 메뉴 정의", () => {
  it("보호 화면 16개가 한 줄씩 있고 AD-001·AD-002는 없다", () => {
    expect(SCREENS.map((s) => s.id)).toEqual(SPEC_SCREEN_IDS.filter((id) => id !== "AD-001" && id !== "AD-002"));
  });

  it("메뉴의 화면 ID는 연결 표에 있고, ready는 화면 연결 여부와 같다", () => {
    for (const item of MENU) {
      const def = SCREENS.find((s) => s.id === item.screen);
      expect(def, `${item.label}: 연결 표에 ${item.screen} 없음`).toBeTruthy();
      expect(item.ready, `${item.label}: ready와 component가 어긋남`).toBe(def?.component != null);
    }
  });
});

describe("로그인하지 않았을 때", () => {
  const protectedPaths = SCREENS.flatMap((s) => [s.path, ...(s.morePaths ?? [])].map((path) => [s.id, path] as const));

  it.each(protectedPaths)("%s %s 는 AD-001로 보내진다", async (_id, path) => {
    openPage(new FakeServer(), concrete(path));
    expect(await screen.findByRole("form", { name: "관리자 로그인" })).toBeTruthy();
  });
});

describe("로그인하지 않고 보호 화면 주소를 열었을 때", () => {
  it("로그인하면 원래 주소의 화면으로 돌아온다 (from 유지)", async () => {
    // "/"는 로그인 뒤 기본으로 가는 곳과 같아 from을 증명하지 못하므로, 다른 화면 주소로 시험합니다.
    openPage(new FakeServer(), ROUTES.users);
    fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-A01" } });
    fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: TEST_PASSWORD } });
    fireEvent.click(screen.getByRole("button", { name: "로그인" }));
    expect(await screen.findByRole("heading", { name: "AD-021 사용자 목록 — 준비 중" })).toBeTruthy();
  });
});

describe("가짜 서버 확장 지점 (FakeServer.on)", () => {
  it("등록한 경로는 로그인한 요청에만 답하고, 등록하지 않은 경로는 404다", async () => {
    const server = new FakeServer();
    server.on("GET", "/signup-requests", ({ account }) => json(200, { data: [{ by: account.loginId }], meta: { traceId: "t" } }));
    server.signInFromOtherApp("TEST-A01");

    const anon = await server.fetch("/api/v1/signup-requests");
    expect(anon.status).toBe(401);

    const refreshed = await server.fetch("/api/v1/auth/tokens", { method: "POST", headers: { "X-Requested-With": "carenote-web" } });
    const token = ((await refreshed.json()) as { data: { accessToken: string } }).data.accessToken;
    const headers = { Authorization: `Bearer ${token}` };
    const ok = await server.fetch("/api/v1/signup-requests", { headers });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { data: { by: string }[] }).data[0]?.by).toBe("TEST-A01");
    expect((await server.fetch("/api/v1/other", { headers })).status).toBe(404);
    expect(error(404, "NOT_FOUND", "x").status).toBe(404);
  });
});

describe("로그인한 상태", () => {
  function signedIn() {
    const server = new FakeServer();
    server.signInFromOtherApp("TEST-A01");
    return server;
  }

  const placeholders = SCREENS.filter((s) => s.component === null);

  it.each(placeholders.flatMap((s) => [s.path, ...(s.morePaths ?? [])].map((path) => [s.id, s.name, path] as const)))(
    "아직 없는 화면 %s(%s) %s 는 '준비 중'이 보인다",
    async (id, name, path) => {
      openPage(signedIn(), concrete(path));
      expect(await screen.findByRole("heading", { name: `${id} ${name} — 준비 중` })).toBeTruthy();
      expect(screen.getByRole("navigation", { name: "관리자 메뉴" })).toBeTruthy();
    },
  );

  it("없는 주소는 NotFound가 보인다", async () => {
    openPage(signedIn(), "/없는-주소");
    expect(await screen.findByText("없는 화면입니다.")).toBeTruthy();
  });

  it("왼쪽 메뉴 13개가 명세 순서·이름대로 보인다", async () => {
    openPage(signedIn(), "/");
    const nav = await screen.findByRole("navigation", { name: "관리자 메뉴" });
    expect(MENU.map((m) => m.label)).toEqual(SPEC_MENU);
    // 숨김 값이 꺼져 있으면(기본) 13개 모두, 켜져 있으면 연결한 화면의 메뉴만 보입니다.
    const shown = HIDE_UNREADY_MENU ? MENU.filter((m) => m.ready).map((m) => m.label) : SPEC_MENU;
    expect(within(nav).getAllByRole("link").map((a) => a.textContent)).toEqual(shown);
  });
});
