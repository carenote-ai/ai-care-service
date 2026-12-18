// 이슈 #485: 사회복지사가 care-app에서 대상자를 등록·수정합니다(SW-050·SW-051, 명세 부록 B 352번). 서버는 mock입니다.
// mock 대상자 목록은 대시보드의 대상자(홍○○·김○○·이○○)로 시작합니다. 값은 모두 가상입니다.
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryCookieJar, createMockServer } from "../../mocks/mockServer.js";
import { createHarness, renderApp, TEST_MOCK } from "../../testing/renderApp.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

interface Sent {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

/** 사회복지사로 로그인해 대시보드에서 "대상자 관리"로 들어갑니다. 보낸 요청 본문을 모읍니다. */
async function openManagement(loginId = "TEST-W01") {
  const cookieJar = createMemoryCookieJar();
  const server = createMockServer({ ...TEST_MOCK, cookieJar });
  const sent: Sent[] = [];
  const fetchSpy: typeof fetch = async (input, init) => {
    const method = init?.method ?? "GET";
    const path = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
    if (method !== "GET" && path.includes("/recipients")) {
      sent.push({ method, path, body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null });
    }
    return server.fetch(input, init);
  };
  const harness = createHarness({ cookieJar, server, fetch: fetchSpy });
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "대시보드" });
  fireEvent.click(await screen.findByRole("button", { name: "대상자 관리" }));
  await screen.findByRole("heading", { name: "대상자 관리" });
  return { harness, sent };
}

const group = (name: string) => screen.getByRole("radiogroup", { name });
const pick = (groupName: string, option: string) => fireEvent.click(within(group(groupName)).getByLabelText(option));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("SW-050 대상자 목록", () => {
  it("배정된 대상자를 상태와 함께 보이고, 상세 주소는 보이지 않는다", async () => {
    await openManagement();
    expect(await screen.findByRole("link", { name: "홍○○ 대상자 수정" })).toBeTruthy();
    expect(screen.getAllByText("운영 중").length).toBeGreaterThan(0);
    expect(screen.queryByText(/상세 주소/)).toBeNull();
  });
});

describe("SW-051 대상자 등록", () => {
  it("필수 항목을 채워 등록하면 등록 중 상태로 목록에 생기고, 소속 기관은 보내지 않는다", async () => {
    const { sent } = await openManagement();
    fireEvent.click(screen.getByRole("button", { name: "대상자 등록" }));
    await screen.findByRole("heading", { name: "대상자 등록" });
    // 소속 기관 칸은 없습니다(본인 기관).
    expect(screen.queryByRole("radiogroup", { name: "소속 기관 (필수)" })).toBeNull();
    type("성명 (필수)", "가상신규");
    type("생년월일 (필수)", "1944-05-06");
    pick("성별 (필수)", "여성");
    pick("대상구분 (필수)", "중점");
    pick("수급여부 (필수)", "기초");
    type("서비스 개시일 (필수)", "2026-12-18");
    type("주소 — 읍·면·동까지 (필수)", "가상시 가상동");
    type("상세 주소 (필수)", "가상아파트 1동 1호");
    fireEvent.click(screen.getByRole("button", { name: "저장" }));

    await screen.findByRole("heading", { name: "대상자 관리" });
    expect(screen.getByText("등록했습니다")).toBeTruthy();
    const row = await screen.findByRole("link", { name: "가상신규 대상자 수정" });
    expect(within(row).getByText("등록 중")).toBeTruthy();
    const post = sent.find((s) => s.method === "POST");
    expect(post?.body).toMatchObject({ name: "가상신규", addressDetail: "가상아파트 1동 1호", sleepStart: "22:00", sleepEnd: "06:00" });
    expect(post?.body).not.toHaveProperty("agencyId");
  });

  it("필수 항목이 빠지면 보내지 않고 칸마다 사유를 보인다", async () => {
    const { sent } = await openManagement();
    fireEvent.click(screen.getByRole("button", { name: "대상자 등록" }));
    await screen.findByRole("heading", { name: "대상자 등록" });
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("입력값을 확인해 주세요. 표시한 항목을 고쳐야 저장됩니다.")).toBeTruthy();
    expect(screen.getAllByText("필수 항목입니다.").length).toBeGreaterThanOrEqual(5);
    expect(sent).toHaveLength(0);
  });
});

describe("SW-051 대상자 수정", () => {
  async function openEdit() {
    const ctx = await openManagement();
    fireEvent.click(await screen.findByRole("link", { name: "홍○○ 대상자 수정" }));
    await screen.findByRole("heading", { name: "대상자 수정" });
    await waitFor(() => expect((screen.getByLabelText("성명 (필수)") as HTMLInputElement).value).toBe("홍○○"));
    return ctx;
  }

  it("상세 주소·비상연락망·생활환경·기저질환은 저장된 값을 보이지 않고 '새로 입력'을 골라야 칸이 열린다", async () => {
    await openEdit();
    expect(screen.queryByLabelText("상세 주소 (필수)")).toBeNull();
    expect(screen.queryByLabelText("기저질환·주의사항")).toBeNull();
    expect(screen.queryByRole("group", { name: "비상연락망" })).toBeNull();
    fireEvent.click(screen.getByLabelText("상세 주소 새로 입력"));
    expect((screen.getByLabelText("상세 주소 (필수)") as HTMLInputElement).value).toBe("");
    // 상태 변경·주소 확인함은 이 화면에 없습니다.
    expect(screen.queryByRole("button", { name: "주소 확인함" })).toBeNull();
  });

  it("바꾼 항목과 새로 입력한 칸만 보낸다", async () => {
    const { sent } = await openEdit();
    type("서비스 개시일 (필수)", "2026-12-02");
    fireEvent.click(screen.getByLabelText("상세 주소 새로 입력"));
    type("상세 주소 (필수)", "가상 새 주소 2호");
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    await screen.findByRole("heading", { name: "대상자 관리" });
    expect(screen.getByText("저장했습니다.")).toBeTruthy();
    const patch = sent.find((s) => s.method === "PATCH");
    expect(patch?.body).toEqual({ serviceStartDate: "2026-12-02", addressDetail: "가상 새 주소 2호" });
  });

  it("아무것도 바꾸지 않으면 보내지 않는다", async () => {
    const { sent } = await openEdit();
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("바뀐 항목이 없습니다.")).toBeTruthy();
    expect(sent).toHaveLength(0);
  });
});
