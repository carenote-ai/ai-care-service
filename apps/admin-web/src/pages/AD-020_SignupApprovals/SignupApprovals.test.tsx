// 이슈 #88 완료 조건을 화면 흐름으로 확인합니다(`AD-020` 가입 승인).
// 가짜 경로는 `testing/fake/signupApprovals.ts`가 `FakeServer.on`으로 등록합니다.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../App";
import { createServices } from "../../services";
import { SessionProvider } from "../../session/SessionProvider";
import { FakeServer } from "../../testing/fakeServer";
import { applicant, installSignupFakes, OTHER_AGENCY_ID, type SignupFakeOptions } from "../../testing/fake/signupApprovals";

/** 관리자로 로그인된 브라우저에서 `path`를 엽니다. */
function open(options: SignupFakeOptions = {}, path = "/signup-approvals") {
  const server = new FakeServer();
  server.signInFromOtherApp("TEST-A01");
  const state = installSignupFakes(server, options);
  render(
    <MemoryRouter initialEntries={[path]}>
      <SessionProvider services={createServices(server.fetch, "/api/v1")}>
        <App />
      </SessionProvider>
    </MemoryRouter>,
  );
  return { server, state };
}

const sent = (server: FakeServer, method: string, path: string) => server.requests.filter((r) => r.method === method && r.path === path);
const listCalls = (server: FakeServer) => server.requests.filter((r) => r.method === "GET" && r.path.startsWith("/users?"));
const table = () => screen.getByRole("table", { name: "승인 대기 가입 신청" });

afterEach(cleanup);

describe("AD-020 가입 승인 — 목록", () => {
  it("메뉴 '가입 승인'으로 열리고, PENDING만 요청해 이름·신청 역할·기관·신청 시각을 보인다", async () => {
    const { server } = open({}, "/");
    const nav = await screen.findByRole("navigation", { name: "관리자 메뉴" });
    const link = within(nav).getByRole("link", { name: "가입 승인" });
    expect(link.getAttribute("href")).toBe("/signup-approvals");
    fireEvent.click(link);
    expect(await screen.findByRole("heading", { name: "가입 승인", level: 1 })).toBeTruthy();
    const row = (await screen.findByRole("rowheader", { name: "가상신청자01" })).closest("tr")!;
    expect(within(row).getByText("생활지원사")).toBeTruthy();
    expect(await within(row).findByText("가상복지관")).toBeTruthy();
    // 2026-12-09T01:30:00Z → 한국 시간 10:30
    expect(within(row).getByText("2026년 12월 9일 10:30")).toBeTruthy();
    expect(within(table()).getByRole("rowheader", { name: "가상신청자02" }).closest("tr")!.textContent).toContain("사회복지사");
    expect(sent(server, "GET", "/users?status=PENDING&limit=20")).toHaveLength(1);
    // 열은 명세 05장 9의 넷과 처리 버튼뿐. 전화번호 열은 두지 않습니다(AD-021에서만 봄).
    expect(within(table()).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["이름", "신청 역할", "기관", "신청 시각", "처리"]);
    expect(screen.queryByText(/전화/)).toBeNull();
  });

  it("서버가 다른 상태의 계정을 섞어 줘도 PENDING 계정만 보인다 (완료 조건 1)", async () => {
    open({
      ignoreStatusQuery: true,
      users: [applicant(1), applicant(2, { status: "ACTIVE" }), applicant(3, { status: "REJECTED" }), applicant(4, { status: "SUSPENDED" })],
    });
    await screen.findByRole("rowheader", { name: "가상신청자01" });
    expect(within(table()).getAllByRole("rowheader").map((h) => h.textContent)).toEqual(["가상신청자01"]);
  });

  it("승인 대기가 없으면 안내와 새로 고침 버튼이 보인다", async () => {
    open({ users: [applicant(1, { status: "ACTIVE" })] });
    expect(await screen.findByText("승인을 기다리는 가입 신청이 없습니다.")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "새로 고침" })).toHaveLength(1);
  });

  it("목록이 길면 '더 보기'로 다음 쪽을 커서로 받는다", async () => {
    const { server } = open({ pageSize: 1 });
    await screen.findByRole("rowheader", { name: "가상신청자01" });
    expect(screen.queryByRole("rowheader", { name: "가상신청자02" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "더 보기" }));
    expect(await screen.findByRole("rowheader", { name: "가상신청자02" })).toBeTruthy();
    expect(server.requests.filter((r) => r.method === "GET" && r.path.startsWith("/users?status=PENDING&limit=20&cursor="))).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "더 보기" })).toBeNull();
  });
});

describe("AD-020 가입 승인 — 응답 순서", () => {
  it("'더 보기' 응답을 기다리는 동안 승인한 줄은 응답이 온 뒤에도 다시 나타나지 않는다", async () => {
    let release!: () => void;
    const holdNextPage = new Promise<void>((resolve) => (release = resolve));
    open({ pageSize: 1, users: [applicant(1), applicant(2), applicant(3)], holdNextPage });
    await screen.findByRole("rowheader", { name: "가상신청자01" });
    fireEvent.click(screen.getByRole("button", { name: "더 보기" }));
    expect(await screen.findByRole("button", { name: "불러오는 중" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "가상신청자01 승인" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "가입 승인" })).getByRole("button", { name: "승인" }));
    expect(await screen.findByText("가상신청자01님을 생활지원사(으)로 승인했습니다.")).toBeTruthy();
    expect(screen.queryByRole("rowheader", { name: "가상신청자01" })).toBeNull();

    release();
    expect(await screen.findByRole("rowheader", { name: "가상신청자02" })).toBeTruthy();
    expect(within(table()).getAllByRole("rowheader").map((h) => h.textContent)).toEqual(["가상신청자02"]);
    expect(screen.getByRole("button", { name: "더 보기" })).toBeTruthy();
  });

  it("409 뒤 새로 받은 목록을, 늦게 온 '더 보기' 응답이 덮지 않는다", async () => {
    let release!: () => void;
    const holdNextPage = new Promise<void>((resolve) => (release = resolve));
    const { server } = open({ pageSize: 2, users: [applicant(1), applicant(2), applicant(3)], processedByOtherAdmin: { id: applicant(1).id, status: "ACTIVE" }, holdNextPage });
    await screen.findByRole("rowheader", { name: "가상신청자02" });
    fireEvent.click(screen.getByRole("button", { name: "더 보기" }));
    await screen.findByRole("button", { name: "불러오는 중" });

    fireEvent.click(screen.getByRole("button", { name: "가상신청자01 승인" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "가입 승인" })).getByRole("button", { name: "승인" }));
    expect(await screen.findByText("이미 처리된 신청입니다. 목록을 새로 불러옵니다.")).toBeTruthy();
    await waitFor(() => expect(within(table()).getAllByRole("rowheader").map((h) => h.textContent)).toEqual(["가상신청자02", "가상신청자03"]));

    release();
    await waitFor(() => expect(server.requests.filter((r) => r.path.includes("cursor="))).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(within(table()).getAllByRole("rowheader").map((h) => h.textContent)).toEqual(["가상신청자02", "가상신청자03"]);
    expect(screen.queryByRole("button", { name: "더 보기" })).toBeNull();
  });

  it("'새로 고침' 뒤에 늦게 온 '더 보기' 응답은 버린다 (새 목록에 끼어들어 줄을 건너뛰지 않음)", async () => {
    let release!: () => void;
    const holdNextPage = new Promise<void>((resolve) => (release = resolve));
    const { server } = open({ pageSize: 1, users: [applicant(1), applicant(2), applicant(3), applicant(4)], holdNextPage, holdOnlyAfterId: applicant(2).id });
    await screen.findByRole("rowheader", { name: "가상신청자01" });
    fireEvent.click(screen.getByRole("button", { name: "더 보기" }));
    await screen.findByRole("rowheader", { name: "가상신청자02" });
    // 두 번째 더 보기(02 뒤부터)는 붙잡혀 있습니다.
    fireEvent.click(screen.getByRole("button", { name: "더 보기" }));
    await screen.findByRole("button", { name: "불러오는 중" });

    fireEvent.click(screen.getByRole("button", { name: "새로 고침" }));
    await waitFor(() => expect(within(table()).getAllByRole("rowheader").map((h) => h.textContent)).toEqual(["가상신청자01"]));

    release();
    await waitFor(() => expect(server.requests.filter((r) => r.path.includes("cursor="))).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(within(table()).getAllByRole("rowheader").map((h) => h.textContent)).toEqual(["가상신청자01"]);
    expect(screen.getByRole("button", { name: "더 보기" })).toBeTruthy();
  });
});

describe("AD-020 가입 승인 — 승인", () => {
  it("역할 선택지는 생활지원사·사회복지사뿐이고 신청 역할이 미리 골라져 있다 (관리자 역할로 승인할 수 없음)", async () => {
    open();
    fireEvent.click(await screen.findByRole("button", { name: "가상신청자01 승인" }));
    const dialog = await screen.findByRole("dialog", { name: "가입 승인" });
    const roles = within(dialog).getByRole("radiogroup", { name: "확정할 역할" });
    expect(within(roles).getAllByRole("radio").map((r) => (r as HTMLInputElement).value)).toEqual(["CARE_WORKER", "SOCIAL_WORKER"]);
    expect(within(roles).queryByLabelText("관리자")).toBeNull();
    expect((within(roles).getByLabelText("생활지원사") as HTMLInputElement).checked).toBe(true);
  });

  it("역할을 바꿔 승인하면 바꾼 역할로 ACTIVE가 되고 목록에서 빠진다 (완료 조건 2)", async () => {
    const { server, state } = open();
    fireEvent.click(await screen.findByRole("button", { name: "가상신청자01 승인" }));
    const dialog = await screen.findByRole("dialog", { name: "가입 승인" });
    fireEvent.click(within(dialog).getByLabelText("사회복지사"));
    expect(within(dialog).getByText("신청 역할과 다른 역할(사회복지사)로 승인합니다.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "승인" }));

    expect(await screen.findByText("가상신청자01님을 사회복지사(으)로 승인했습니다.")).toBeTruthy();
    const id = applicant(1).id;
    expect(sent(server, "POST", `/users/${id}/approval`).map((r) => r.body)).toEqual([{ decision: "APPROVE", role: "SOCIAL_WORKER" }]);
    expect(state.users.find((u) => u.id === id)).toMatchObject({ status: "ACTIVE", role: "SOCIAL_WORKER" });
    expect(screen.queryByRole("dialog", { name: "가입 승인" })).toBeNull();
    expect(screen.queryByRole("rowheader", { name: "가상신청자01" })).toBeNull();
    expect(screen.getByRole("rowheader", { name: "가상신청자02" })).toBeTruthy();
  });

  it("확인 버튼을 연달아 눌러도 승인 요청은 한 번만 간다", async () => {
    const { server } = open();
    fireEvent.click(await screen.findByRole("button", { name: "가상신청자01 승인" }));
    const confirm = within(await screen.findByRole("dialog", { name: "가입 승인" })).getByRole("button", { name: "승인" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(await screen.findByText("가상신청자01님을 생활지원사(으)로 승인했습니다.")).toBeTruthy();
    expect(sent(server, "POST", `/users/${applicant(1).id}/approval`)).toHaveLength(1);
  });

  it("확인 창에서 취소하면 요청을 보내지 않는다", async () => {
    const { server } = open();
    fireEvent.click(await screen.findByRole("button", { name: "가상신청자01 승인" }));
    const dialog = await screen.findByRole("dialog", { name: "가입 승인" });
    fireEvent.click(within(dialog).getByRole("button", { name: "취소" }));
    expect(screen.queryByRole("dialog", { name: "가입 승인" })).toBeNull();
    expect(server.requests.filter((r) => r.method === "POST" && r.path.endsWith("/approval"))).toHaveLength(0);
  });

  it("다른 기관 신청이라 403이면 창 안에 안내가 보이고 목록은 그대로다", async () => {
    open({ users: [applicant(1, { agencyId: OTHER_AGENCY_ID })], forbiddenAgencyId: OTHER_AGENCY_ID });
    fireEvent.click(await screen.findByRole("button", { name: "가상신청자01 승인" }));
    const dialog = await screen.findByRole("dialog", { name: "가입 승인" });
    fireEvent.click(within(dialog).getByRole("button", { name: "승인" }));
    expect(await within(dialog).findByText("이 신청을 처리할 권한이 없습니다. 다른 기관의 신청일 수 있습니다.")).toBeTruthy();
    expect(screen.getByRole("rowheader", { name: "가상신청자01" })).toBeTruthy();
  });
});

describe("AD-020 가입 승인 — 반려", () => {
  it("사유 없이 반려할 수 없다 — 빈칸·공백만이면 확인 버튼이 막히고 요청이 가지 않는다 (완료 조건 3)", async () => {
    const { server } = open();
    fireEvent.click(await screen.findByRole("button", { name: "가상신청자01 반려" }));
    const dialog = await screen.findByRole("dialog", { name: "가입 반려" });
    const confirm = within(dialog).getByRole("button", { name: "반려" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("반려 사유 (필수)"), { target: { value: "   " } });
    expect(confirm.disabled).toBe(true);
    expect(within(dialog).getByText("반려 사유를 입력해 주세요.")).toBeTruthy();
    fireEvent.click(confirm);
    expect(server.requests.filter((r) => r.method === "POST" && r.path.endsWith("/approval"))).toHaveLength(0);
  });

  it("확인 버튼을 연달아 눌러도 반려 요청은 한 번만 간다", async () => {
    const { server } = open();
    fireEvent.click(await screen.findByRole("button", { name: "가상신청자01 반려" }));
    const dialog = await screen.findByRole("dialog", { name: "가입 반려" });
    fireEvent.change(within(dialog).getByLabelText("반려 사유 (필수)"), { target: { value: "중복 신청" } });
    const confirm = within(dialog).getByRole("button", { name: "반려" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(await screen.findByText("가상신청자01님의 가입 신청을 반려했습니다.")).toBeTruthy();
    expect(sent(server, "POST", `/users/${applicant(1).id}/approval`)).toHaveLength(1);
  });

  it("사유를 적으면 앞뒤 공백을 뺀 사유로 REJECTED가 되고 목록에서 빠진다", async () => {
    const { server, state } = open();
    fireEvent.click(await screen.findByRole("button", { name: "가상신청자02 반려" }));
    const dialog = await screen.findByRole("dialog", { name: "가입 반려" });
    fireEvent.change(within(dialog).getByLabelText("반려 사유 (필수)"), { target: { value: "  소속 기관 확인이 필요합니다.  " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "반려" }));

    expect(await screen.findByText("가상신청자02님의 가입 신청을 반려했습니다.")).toBeTruthy();
    const id = applicant(2).id;
    expect(sent(server, "POST", `/users/${id}/approval`).map((r) => r.body)).toEqual([{ decision: "REJECT", reason: "소속 기관 확인이 필요합니다." }]);
    expect(state.users.find((u) => u.id === id)).toMatchObject({ status: "REJECTED", rejectedReason: "소속 기관 확인이 필요합니다." });
    expect(screen.queryByRole("rowheader", { name: "가상신청자02" })).toBeNull();
  });
});

describe("AD-020 가입 승인 — 다른 관리자가 먼저 처리함 (409 USER_STATUS_CONFLICT)", () => {
  it("이미 처리된 신청을 승인하면 '이미 처리된 신청입니다'가 보이고 목록을 새로 받는다 (완료 조건 4)", async () => {
    const id = applicant(1).id;
    const { server } = open({ processedByOtherAdmin: { id, status: "ACTIVE" } });
    fireEvent.click(await screen.findByRole("button", { name: "가상신청자01 승인" }));
    const dialog = await screen.findByRole("dialog", { name: "가입 승인" });
    expect(listCalls(server)).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "승인" }));

    expect(await screen.findByText("이미 처리된 신청입니다. 목록을 새로 불러옵니다.")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "가입 승인" })).toBeNull();
    await waitFor(() => expect(listCalls(server)).toHaveLength(2));
    // 새로 받은 목록에는 다른 관리자가 처리한 신청이 없습니다.
    await waitFor(() => expect(screen.queryByRole("rowheader", { name: "가상신청자01" })).toBeNull());
    expect(await screen.findByRole("rowheader", { name: "가상신청자02" })).toBeTruthy();
  });

  it("이미 처리된 신청을 반려해도 같은 안내와 새 목록이 보인다", async () => {
    const id = applicant(2).id;
    const { server } = open({ processedByOtherAdmin: { id, status: "REJECTED" } });
    fireEvent.click(await screen.findByRole("button", { name: "가상신청자02 반려" }));
    const dialog = await screen.findByRole("dialog", { name: "가입 반려" });
    fireEvent.change(within(dialog).getByLabelText("반려 사유 (필수)"), { target: { value: "중복 신청" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "반려" }));

    expect(await screen.findByText("이미 처리된 신청입니다. 목록을 새로 불러옵니다.")).toBeTruthy();
    await waitFor(() => expect(listCalls(server)).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole("rowheader", { name: "가상신청자02" })).toBeNull());
    expect(screen.getByRole("rowheader", { name: "가상신청자01" })).toBeTruthy();
  });
});
