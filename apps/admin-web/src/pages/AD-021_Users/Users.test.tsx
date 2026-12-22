// 이슈 #163 완료 조건 중 `AD-021`에 해당하는 것을 화면 흐름으로 확인합니다. 가짜 경로는 `testing/fake/users.ts`입니다.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../App";
import { createServices } from "../../services";
import { SessionProvider } from "../../session/SessionProvider";
import { FakeServer } from "../../testing/fakeServer";
import { installUserFakes, member, TEMP_PASSWORD, type UserFakeOptions } from "../../testing/fake/users";

function open(options: UserFakeOptions = {}, path = "/users") {
  const server = new FakeServer();
  server.signInFromOtherApp("TEST-A01");
  const state = installUserFakes(server, options);
  render(
    <MemoryRouter initialEntries={[path]}>
      <SessionProvider services={createServices(server.fetch, "/api/v1")}>
        <App />
      </SessionProvider>
    </MemoryRouter>,
  );
  return { server, state };
}

const patches = (server: FakeServer) => server.requests.filter((r) => r.method === "PATCH");
const table = () => screen.getByRole("table", { name: "전체 사용자" });
const row = (name: string) => within(table()).getByRole("rowheader", { name }).closest("tr")!;

afterEach(cleanup);

describe("AD-021 사용자 목록 — 표", () => {
  it("메뉴 '사용자'로 열리고 이름·역할·기관·상태·전화번호를 보인다 (담당자·보호자 전화번호)", async () => {
    open({}, "/");
    const nav = await screen.findByRole("navigation", { name: "관리자 메뉴" });
    const link = within(nav).getByRole("link", { name: "사용자" });
    expect(link.getAttribute("href")).toBe("/users");
    fireEvent.click(link);
    expect(await screen.findByRole("heading", { name: "사용자", level: 1 })).toBeTruthy();
    const r = (await screen.findByRole("rowheader", { name: "가상사용자01" })).closest("tr")!;
    expect(within(r).getByText("생활지원사")).toBeTruthy();
    expect(within(r).getByText("사용 중")).toBeTruthy();
    expect(within(r).getByText("010-0000-0001")).toBeTruthy();
    expect(await within(r).findByText("가상복지관")).toBeTruthy();
    expect(within(row("가상사용자02")).getByText("보호자")).toBeTruthy();
    expect(within(row("가상사용자03")).getByText("정지")).toBeTruthy();
    expect(within(table()).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["이름", "역할", "기관", "상태", "전화번호", "처리"]);
  });

  it("상태·역할 필터를 바꾸면 그 조건으로 서버에 다시 요청한다", async () => {
    const { server } = open();
    await screen.findByRole("rowheader", { name: "가상사용자01" });
    fireEvent.change(screen.getByLabelText("상태"), { target: { value: "SUSPENDED" } });
    await waitFor(() => expect(screen.queryByRole("rowheader", { name: "가상사용자01" })).toBeNull());
    expect(screen.getByRole("rowheader", { name: "가상사용자03" })).toBeTruthy();
    expect(server.requests.some((r) => r.path === "/users?limit=20&status=SUSPENDED")).toBe(true);
    fireEvent.change(screen.getByLabelText("상태"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("역할"), { target: { value: "GUARDIAN" } });
    await waitFor(() => expect(screen.queryByRole("rowheader", { name: "가상사용자01" })).toBeNull());
    expect(screen.getByRole("rowheader", { name: "가상사용자02" })).toBeTruthy();
    expect(server.requests.some((r) => r.path === "/users?limit=20&role=GUARDIAN")).toBe(true);
  });

  it("목록이 길면 '더 보기'로 다음 쪽을 커서로 받는다", async () => {
    open({ pageSize: 1 });
    await screen.findByRole("rowheader", { name: "가상사용자01" });
    expect(screen.queryByRole("rowheader", { name: "가상사용자02" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "더 보기" }));
    expect(await screen.findByRole("rowheader", { name: "가상사용자02" })).toBeTruthy();
  });

  it("조건에 맞는 사용자가 없으면 안내가 보인다", async () => {
    open({ users: [] });
    expect(await screen.findByText("조건에 맞는 사용자가 없습니다.")).toBeTruthy();
  });
});

describe("AD-021 사용자 목록 — 임시 비밀번호 초기화", () => {
  it("초기화하면 임시 비밀번호가 창에 한 번만 보이고, 닫으면 화면 어디에도 없다 (완료 조건 1)", async () => {
    const { server } = open();
    await screen.findByRole("rowheader", { name: "가상사용자01" });
    fireEvent.click(screen.getByRole("button", { name: "가상사용자01 임시 비밀번호 초기화" }));
    // 확인 전에는 요청하지 않는다.
    expect(patches(server)).toHaveLength(0);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "초기화" }));
    const dialog = await screen.findByRole("dialog", { name: "임시 비밀번호" });
    expect(within(dialog).getByText(TEMP_PASSWORD)).toBeTruthy();
    expect(patches(server)).toHaveLength(1);
    expect(patches(server)[0]?.body).toEqual({ action: "RESET_PASSWORD" });
    fireEvent.click(within(dialog).getByRole("button", { name: "확인했습니다" }));
    await waitFor(() => expect(screen.queryByText(TEMP_PASSWORD)).toBeNull());
    expect(document.body.textContent).not.toContain(TEMP_PASSWORD);
    // 표에는 임시 비밀번호 상태만 보인다.
    expect(within(row("가상사용자01")).getByText("임시 비밀번호")).toBeTruthy();
    // 목록을 새로 받아도 값은 없다.
    fireEvent.click(screen.getByRole("button", { name: "새로 고침" }));
    await screen.findByRole("rowheader", { name: "가상사용자01" });
    expect(document.body.textContent).not.toContain(TEMP_PASSWORD);
  });

  it("정지된 계정에는 초기화 버튼이 없다", async () => {
    open();
    await screen.findByRole("rowheader", { name: "가상사용자03" });
    expect(screen.queryByRole("button", { name: "가상사용자03 임시 비밀번호 초기화" })).toBeNull();
  });
});

describe("AD-021 사용자 목록 — 정지·해제", () => {
  it("정지하면 상태가 바뀌고 해제 버튼이 나온다. 해제하면 다시 사용 중이다", async () => {
    const { server } = open();
    await screen.findByRole("rowheader", { name: "가상사용자01" });
    fireEvent.click(screen.getByRole("button", { name: "가상사용자01 정지" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "정지" }));
    expect(await screen.findByText("가상사용자01님의 계정을 정지했습니다.")).toBeTruthy();
    expect(within(row("가상사용자01")).getByText("정지")).toBeTruthy();
    expect(patches(server)[0]?.body).toEqual({ action: "SUSPEND" });

    fireEvent.click(screen.getByRole("button", { name: "가상사용자01 정지 해제" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "해제" }));
    expect(await screen.findByText("가상사용자01님의 정지를 해제했습니다.")).toBeTruthy();
    expect(within(row("가상사용자01")).getByText("사용 중")).toBeTruthy();
    expect(patches(server)[1]?.body).toEqual({ action: "RESUME" });
  });

  it("1·2차로 배정된 계정을 정지하면 409 안내가 창에 보이고 상태는 그대로다 (완료 조건 5)", async () => {
    const { state } = open({ assignedIds: [member(1).id] });
    await screen.findByRole("rowheader", { name: "가상사용자01" });
    fireEvent.click(screen.getByRole("button", { name: "가상사용자01 정지" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "정지" }));
    expect(await screen.findByText(/배정된 계정은 정지할 수 없습니다/)).toBeTruthy();
    expect(state.users.find((u) => u.id === member(1).id)?.status).toBe("ACTIVE");
    expect(within(row("가상사용자01")).getByText("사용 중")).toBeTruthy();
  });

  it("관리자 계정에는 정지 버튼이 없다", async () => {
    open({ users: [member(1, { role: "ADMIN", phone: null })] });
    await screen.findByRole("rowheader", { name: "가상사용자01" });
    expect(screen.queryByRole("button", { name: "가상사용자01 정지" })).toBeNull();
    expect(within(row("가상사용자01")).getByText("-")).toBeTruthy();
  });
});

describe("AD-021 사용자 목록 — 본인 줄", () => {
  it("로그인한 관리자 본인 줄에는 초기화·정지 버튼이 없다", async () => {
    open({ users: [member(1, { id: "00000000-0000-4000-8000-0000000000a1", role: "SOCIAL_WORKER" }), member(2)] });
    await screen.findByRole("rowheader", { name: "가상사용자01" });
    expect(screen.queryByRole("button", { name: "가상사용자01 임시 비밀번호 초기화" })).toBeNull();
    expect(screen.queryByRole("button", { name: "가상사용자01 정지" })).toBeNull();
    expect(screen.getByRole("button", { name: "가상사용자02 임시 비밀번호 초기화" })).toBeTruthy();
  });
});
