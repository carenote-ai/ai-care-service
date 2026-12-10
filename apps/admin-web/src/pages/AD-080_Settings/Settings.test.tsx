// 이슈 #198 완료 조건을 화면 흐름으로 확인합니다(`AD-080` 설정값 조회).
// 가짜 경로는 `testing/fakeServer.ts`를 고치지 않고 `FakeServer.on`으로 등록합니다.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import type { DetectionSettingsResponse } from "@ai-care/contracts";
import { App } from "../../App";
import { createServices } from "../../services";
import { SessionProvider } from "../../session/SessionProvider";
import { error, FakeServer, json, type FakeHandler } from "../../testing/fakeServer";

// 시험용 가상 값입니다(실제 설정 파일의 값이 아님).
const OPERATION: DetectionSettingsResponse = {
  profile: "operation",
  items: [
    { key: "alert.read_timeout_sec", value: 60 },
    { key: "alert.send_retry_delays_sec", value: [2, 5] },
    { key: "alert.escalation_hard_limit_sec", value: null },
    { key: "fall.hip_drop_ratio", value: 0.3 },
    { key: "report.daily_batch_time", value: "10:00" },
  ],
};

const DEMO: DetectionSettingsResponse = { profile: "demo", items: [{ key: "alert.read_timeout_sec", value: 15 }] };

const ok = (data: unknown): Response => json(200, { data, meta: { traceId: "t" } });

function open(handler: FakeHandler, path = "/settings") {
  const server = new FakeServer();
  server.signInFromOtherApp("TEST-A01");
  server.on("GET", "/settings/detection", handler);
  render(
    <MemoryRouter initialEntries={[path]}>
      <SessionProvider services={createServices(server.fetch, "/api/v1")}>
        <App />
      </SessionProvider>
    </MemoryRouter>,
  );
  return server;
}

const settingsCalls = (server: FakeServer) => server.requests.filter((r) => r.path === "/settings/detection");
const rowOf = (key: string) => screen.getByRole("rowheader", { name: key }).closest("tr")!;

afterEach(cleanup);

describe("AD-080 설정값 조회", () => {
  it("메뉴 '설정'으로 열리고, 현재 프로필과 서버가 준 값을 그대로 보인다 (완료 조건 1)", async () => {
    const server = open(() => ok(OPERATION), "/");
    const nav = await screen.findByRole("navigation", { name: "관리자 메뉴" });
    const link = within(nav).getByRole("link", { name: "설정" });
    expect(link.getAttribute("href")).toBe("/settings");
    fireEvent.click(link);
    expect(await screen.findByRole("heading", { name: "설정값 조회", level: 1 })).toBeTruthy();
    expect(await screen.findByText("운영")).toBeTruthy();
    expect(screen.getByText("설정 파일의 profile 값: operation")).toBeTruthy();
    // 키는 설정 파일의 이름 그대로, 값도 그대로입니다.
    expect(within(rowOf("alert.read_timeout_sec")).getByText("60")).toBeTruthy();
    expect(within(rowOf("alert.send_retry_delays_sec")).getByText("2, 5")).toBeTruthy();
    expect(within(rowOf("alert.escalation_hard_limit_sec")).getByText("비어 있음")).toBeTruthy();
    expect(within(rowOf("fall.hip_drop_ratio")).getByText("0.3")).toBeTruthy();
    expect(within(rowOf("report.daily_batch_time")).getByText("10:00")).toBeTruthy();
    // 서버가 준 줄 수만큼만 보입니다.
    expect(screen.getAllByRole("rowheader")).toHaveLength(OPERATION.items.length);
    // 구역별 표
    expect(screen.getByRole("table", { name: "alert 설정값" })).toBeTruthy();
    expect(screen.getByRole("table", { name: "fall 설정값" })).toBeTruthy();
    expect(screen.getByRole("table", { name: "report 설정값" })).toBeTruthy();
    const calls = settingsCalls(server);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
  });

  it("시연 프로필이면 '시연'으로 보인다", async () => {
    open(() => ok(DEMO));
    expect(await screen.findByText("시연")).toBeTruthy();
    expect(within(rowOf("alert.read_timeout_sec")).getByText("15")).toBeTruthy();
    expect(screen.queryByText("운영")).toBeNull();
  });

  it("읽기 전용이다: 입력칸·저장 버튼이 없고 GET만 부른다 (완료 조건 2)", async () => {
    const server = open(() => ok(OPERATION));
    await screen.findByRole("rowheader", { name: "alert.read_timeout_sec" });
    expect(screen.getByText(/읽기 전용입니다/)).toBeTruthy();
    // 설정값 표 안만 봅니다. 같은 화면에 다른 기능의 입력이 생겨도(#417) 이 시험은 그대로입니다.
    const tables = screen.getAllByRole("table");
    expect(tables.length).toBeGreaterThan(0);
    for (const settingsTable of tables) {
      for (const role of ["textbox", "spinbutton", "combobox", "checkbox", "switch", "button", "link"]) {
        expect(within(settingsTable).queryAllByRole(role), role).toHaveLength(0);
      }
      expect(settingsTable.querySelectorAll("input, select, textarea, [contenteditable]")).toHaveLength(0);
    }
    expect(screen.queryByRole("button", { name: /저장|수정|변경|적용/ })).toBeNull();
    const main = screen.getByRole("main");
    fireEvent.click(within(main).getByRole("button", { name: "새로 고침" }));
    await waitFor(() => expect(settingsCalls(server)).toHaveLength(2));
    expect(settingsCalls(server).every((r) => r.method === "GET" && r.body === undefined)).toBe(true);
  });

  it("서버가 칸을 더 보내도(비밀값처럼 보이는 칸 포함) 화면에 그리지 않는다", async () => {
    open(() =>
      ok({
        profile: "operation",
        items: [{ key: "alert.read_timeout_sec", value: 60, note: "leak-marker-item" }],
        env: { SOME_SECRET: "leak-marker-env" },
      }),
    );
    await screen.findByRole("rowheader", { name: "alert.read_timeout_sec" });
    expect(document.body.textContent).not.toContain("leak-marker");
  });

  it("관리자가 아니어서 403이면 권한 안내를 보이고 값은 보이지 않는다 (완료 조건 4)", async () => {
    open(() => error(403, "AUTH_ROLE_FORBIDDEN", "권한이 없습니다."));
    expect(await screen.findByText("관리자 권한이 바뀌었을 수 있습니다.")).toBeTruthy();
    expect(screen.queryAllByRole("rowheader")).toHaveLength(0);
  });

  it("불러오지 못하면 오류와 다시 시도가 보이고, 다시 시도하면 값을 보인다", async () => {
    let fail = true;
    open(() => (fail ? error(500, "INTERNAL_ERROR", "서버 오류") : ok(OPERATION)));
    expect(await screen.findByText("설정값을 불러오지 못했습니다.")).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
    expect(await screen.findByRole("rowheader", { name: "alert.read_timeout_sec" })).toBeTruthy();
  });

  it("응답 형식이 계약과 다르면(모르는 프로필) 값 대신 오류를 보인다", async () => {
    open(() => ok({ profile: "staging", items: [] }));
    expect(await screen.findByText("설정값을 불러오지 못했습니다.")).toBeTruthy();
  });
});
