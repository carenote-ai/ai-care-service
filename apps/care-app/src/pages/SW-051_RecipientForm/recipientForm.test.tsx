// 이슈 #485: 사회복지사가 care-app에서 대상자를 등록·수정합니다(SW-050·SW-051, 명세 부록 B 352번). 서버는 mock입니다.
// 이슈 #957: 등록 폼은 필수 8칸·동의 체크와 접힌 추가 정보 두 구역이고, 등록하면 담당자 배정(SW-052)으로 이어집니다(부록 B 356번).
// mock 대상자 목록은 대시보드의 대상자(홍○○·김○○·이○○)로 시작합니다. 값은 모두 가상입니다.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { kstMidnight, kstToday } from "../../features/recipientManage/labels.js";
import { createMemoryCookieJar, createMockServer } from "../../mocks/mockServer.js";
import { createHarness, renderApp, router, TEST_MOCK } from "../../testing/renderApp.js";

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
    expect(await screen.findByRole("link", { name: "홍○○ 대상자 상세" })).toBeTruthy();
    expect(screen.getAllByText("운영 중").length).toBeGreaterThan(0);
    expect(screen.queryByText(/상세 주소/)).toBeNull();
  });
});

describe("SW-051 대상자 등록", () => {
  /** 필수 8칸 가운데 기본값이 없는 칸(성명·생년월일·성별·주소·상세 주소·수급여부)을 채웁니다. 대상구분·서비스 개시일은 기본값을 씁니다. */
  async function openNewAndFill(name = "가상신규") {
    const ctx = await openManagement();
    fireEvent.click(screen.getByRole("button", { name: "대상자 등록" }));
    await screen.findByRole("heading", { name: "대상자 등록" });
    type("성명 (필수)", name);
    type("생년월일 (필수)", "1944-05-06");
    pick("성별 (필수)", "여성");
    pick("수급여부 (필수)", "기초");
    type("주소 — 읍·면·동까지 (필수)", "가상시 가상동");
    type("상세 주소 (필수)", "가상아파트 1동 1호");
    return ctx;
  }

  it("필수 8칸과 동의 체크가 위에 있고 추가 정보는 접혀 있으며, 서비스 개시일은 오늘·대상구분은 일반이다", async () => {
    await openManagement();
    fireEvent.click(screen.getByRole("button", { name: "대상자 등록" }));
    await screen.findByRole("heading", { name: "대상자 등록" });
    const required = screen.getByRole("heading", { name: "필수" }).closest("section")!;
    for (const label of ["성명 (필수)", "생년월일 (필수)", "주소 — 읍·면·동까지 (필수)", "상세 주소 (필수)", "서비스 개시일 (필수)"]) {
      expect(within(required).getByLabelText(label)).toBeTruthy();
    }
    for (const name of ["성별 (필수)", "대상구분 (필수)", "수급여부 (필수)"]) expect(within(required).getByRole("radiogroup", { name })).toBeTruthy();
    expect(within(required).getByLabelText("수집 동의 받음")).toBeTruthy();
    expect(within(required).getByLabelText("건강정보 처리 동의 받음")).toBeTruthy();
    expect((screen.getByLabelText("서비스 개시일 (필수)") as HTMLInputElement).value).toBe(kstToday());
    expect((within(group("대상구분 (필수)")).getByLabelText("일반") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("생년월일 (필수)") as HTMLInputElement).value).toBe("");
    // 추가 정보는 처음에 접혀 있습니다.
    const toggle = screen.getByRole("button", { name: "추가 정보 (나중에 입력 가능)" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByLabelText("전화번호")).toBeNull();
    expect(screen.queryByLabelText("취침 시작 (필수)")).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "추가 정보 접기" }).getAttribute("aria-expanded")).toBe("true");
    for (const label of ["전화번호", "생활환경 일반사항", "기저질환·주의사항", "취침 시작 (필수)", "취침 종료 (필수)"]) expect(screen.getByLabelText(label)).toBeTruthy();
    expect(screen.getByRole("radiogroup", { name: "실시간 영상 열람 동의" })).toBeTruthy();
  });

  it("동의를 체크하면 동의일이 오늘로 채워지고, 등록하면 담당자 배정(SW-052)으로 가며 소속 기관은 보내지 않는다", async () => {
    const { sent } = await openNewAndFill();
    // 소속 기관 칸은 없습니다(본인 기관).
    expect(screen.queryByRole("radiogroup", { name: "소속 기관 (필수)" })).toBeNull();
    fireEvent.click(screen.getByLabelText("수집 동의 받음"));
    fireEvent.click(screen.getByLabelText("건강정보 처리 동의 받음"));
    expect((screen.getByLabelText("수집 동의일") as HTMLInputElement).value).toBe(kstToday());
    expect((screen.getByLabelText("건강정보 처리 동의일") as HTMLInputElement).value).toBe(kstToday());
    fireEvent.click(screen.getByRole("button", { name: "저장" }));

    await screen.findByRole("heading", { name: "담당자 배정" });
    expect(await screen.findByText("등록했습니다")).toBeTruthy();
    expect(screen.getByText("담당자를 배정해 주세요.")).toBeTruthy();
    const post = sent.find((s) => s.method === "POST");
    expect(post?.body).toMatchObject({
      name: "가상신규",
      addressDetail: "가상아파트 1동 1호",
      careGroup: "GENERAL",
      serviceStartDate: kstToday(),
      collectionConsentedAt: kstMidnight(kstToday()),
      healthConsentedAt: kstMidnight(kstToday()),
      sleepStart: "22:00",
      sleepEnd: "06:00",
    });
    expect(post?.body).not.toHaveProperty("agencyId");
  });

  it("추가 정보 구역의 칸에 오류가 있으면 구역을 펼쳐 보인다", async () => {
    await openNewAndFill();
    fireEvent.click(screen.getByRole("button", { name: "추가 정보 (나중에 입력 가능)" }));
    type("취침 시작 (필수)", "");
    fireEvent.click(screen.getByRole("button", { name: "추가 정보 접기" }));
    expect(screen.queryByLabelText("취침 시작 (필수)")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("입력값을 확인해 주세요. 표시한 항목을 고쳐야 저장됩니다.")).toBeTruthy();
    expect(screen.getByLabelText("취침 시작 (필수)")).toBeTruthy();
  });

  it("필수 항목이 빠지면 보내지 않고 칸마다 사유를 보인다", async () => {
    const { sent } = await openManagement();
    fireEvent.click(screen.getByRole("button", { name: "대상자 등록" }));
    await screen.findByRole("heading", { name: "대상자 등록" });
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("입력값을 확인해 주세요. 표시한 항목을 고쳐야 저장됩니다.")).toBeTruthy();
    // 대상구분·서비스 개시일은 기본값이 있어 빠지지 않습니다. 성명·생년월일·성별·주소·상세 주소·수급여부가 빠집니다.
    expect(screen.getAllByText("필수 항목입니다.").length).toBeGreaterThanOrEqual(5);
    expect(sent).toHaveLength(0);
  });
});

describe("다른 역할이 주소로 연 대상자 관리 (이슈 1064)", () => {
  it("생활지원사에게는 '대상자 등록'과 입력 칸을 보이지 않고 안내만 보인다", async () => {
    renderApp("/");
    fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-S01" } });
    fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "로그인" }));
    await screen.findByRole("heading", { name: "홈" });
    act(() => router.navigate!("/sw/recipients"));
    expect(await screen.findByText(/볼 수 없습니다|권한/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "대상자 등록" })).toBeNull();
    act(() => router.navigate!("/sw/recipients/new"));
    expect(await screen.findByText(/볼 수 없습니다|권한/)).toBeTruthy();
    expect(screen.queryByLabelText("성명 (필수)")).toBeNull();
  });
});

describe("SW-051 대상자 수정", () => {
  async function openEdit() {
    const ctx = await openManagement();
    // 줄을 누르면 `ST-040`이고, 수정은 그 화면의 "정보 수정"으로 들어갑니다(05장 SW-050, #1052).
    fireEvent.click(await screen.findByRole("link", { name: "홍○○ 대상자 상세" }));
    fireEvent.click(await screen.findByRole("button", { name: "정보 수정" }));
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
    // 저장하면 `ST-040`으로 돌아가 안내를 보입니다(#1052).
    expect(await screen.findByText("저장했습니다.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "정보 수정" })).toBeTruthy();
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

describe("SW-052 담당자 배정 (이슈 957)", () => {
  /** 사회복지사가 새 대상자를 등록해 SW-052까지 옵니다. */
  async function registerAndOpenAssignment(consent = true) {
    const ctx = await openManagement();
    fireEvent.click(screen.getByRole("button", { name: "대상자 등록" }));
    await screen.findByRole("heading", { name: "대상자 등록" });
    type("성명 (필수)", "가상배정");
    type("생년월일 (필수)", "1944-05-06");
    pick("성별 (필수)", "남성");
    pick("수급여부 (필수)", "일반");
    type("주소 — 읍·면·동까지 (필수)", "가상시 가상동");
    type("상세 주소 (필수)", "가상아파트 2동 2호");
    if (consent) {
      fireEvent.click(screen.getByLabelText("수집 동의 받음"));
      fireEvent.click(screen.getByLabelText("건강정보 처리 동의 받음"));
    }
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    await screen.findByRole("heading", { name: "담당자 배정" });
    await screen.findByRole("radiogroup", { name: "1차 담당자" });
    return ctx;
  }

  const chosen = (groupName: string) => within(group(groupName)).getAllByRole("radio").find((r) => (r as HTMLInputElement).checked);

  it("처음 배정이면 2차가 본인으로 채워져 있고, 본인은 뺄 수 없으며 후보에 전화번호가 없다", async () => {
    await registerAndOpenAssignment();
    expect(chosen("1차 담당자")).toBeUndefined();
    expect((within(group("2차 담당자")).getByLabelText(/박○○ \(본인\)/) as HTMLInputElement).checked).toBe(true);
    // 지금 배정에는 등록한 본인이 있습니다.
    expect(within(screen.getByRole("list", { name: "지금 배정" })).getByText(/박○○ \(본인\)/)).toBeTruthy();
    // 본인을 빼는 체크박스는 없습니다.
    expect(screen.queryByRole("checkbox", { name: /박○○/ })).toBeNull();
    // 후보마다 수신 가능 여부가 보입니다(알림꺼짐생활지원사는 "수신 불가").
    expect(within(group("1차 담당자")).getByLabelText(/^알림꺼짐생활지원사 · 생활지원사 · 수신 불가$/)).toBeTruthy();
    expect(screen.queryByText(/010-/)).toBeNull();
    // KRDS는 `legend`를 숨기므로 "함께 볼 담당자" 제목은 보이는 글자로 두고 묶음 이름으로 잇습니다(이슈 1036).
    const members = screen.getByRole("group", { name: "함께 볼 담당자" });
    expect(members.tagName).not.toBe("FIELDSET");
    expect(within(members).getByText("함께 볼 담당자")).toBeTruthy();
  });

  it("1차를 고르고 저장하면 본인을 포함한 배정을 보내고 대상자 상세(ST-040)로 간다. 상세의 '담당자 배정'에서 다시 연다", async () => {
    const { sent } = await registerAndOpenAssignment();
    fireEvent.click(within(group("1차 담당자")).getByLabelText(/^가상생활지원사/));
    fireEvent.click(screen.getByRole("checkbox", { name: /^가상사회복지사/ }));
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    await screen.findByRole("tab", { name: "개요" });
    const put = sent.find((s) => s.method === "PUT");
    expect(put?.path).toMatch(/\/recipients\/[^/]+\/assignments$/);
    expect(put?.body).toEqual({
      assignments: [
        { userId: "20000000-0000-4000-8000-0000000000c1", alertPriority: 1 },
        { userId: expect.any(String), alertPriority: 2 },
        { userId: "20000000-0000-4000-8000-0000000000c3", alertPriority: null },
      ],
    });
    // ST-040 개요의 담당자 카드에서 "담당자 배정"으로 같은 화면을 엽니다(사회복지사).
    fireEvent.click(await screen.findByRole("button", { name: "담당자 배정" }));
    await screen.findByRole("heading", { name: "담당자 배정" });
    await waitFor(() => expect((within(group("1차 담당자")).getByLabelText(/^가상생활지원사/) as HTMLInputElement).checked).toBe(true));
    expect(screen.queryByText("등록했습니다")).toBeNull();
  });

  it("'나중에'를 누르면 저장하지 않고 대상자 목록으로 가며, 준비 중인 줄에 남은 조건 수가 보인다", async () => {
    const { sent } = await registerAndOpenAssignment(false);
    fireEvent.click(screen.getByRole("button", { name: "나중에" }));
    await screen.findByRole("heading", { name: "대상자 관리" });
    expect(sent.some((s) => s.method === "PUT")).toBe(false);
    const row = await screen.findByRole("link", { name: "가상배정 대상자 상세" });
    // 배정·수집 동의·건강정보 동의·감지 폰 4개가 남습니다(mock 계산).
    expect(within(row).getByText("남은 조건 4개")).toBeTruthy();
    // 운영 중인 줄에는 붙지 않습니다.
    expect(within(screen.getByRole("link", { name: "홍○○ 대상자 상세" })).queryByText(/남은 조건/)).toBeNull();
  });

  it("1·2차에 수신 불가인 사람을 넣으면 경고를 보이고 저장은 막지 않는다", async () => {
    const { sent } = await registerAndOpenAssignment();
    fireEvent.click(within(group("1차 담당자")).getByLabelText(/^알림꺼짐생활지원사/));
    expect(screen.getByText("이 담당자는 긴급 알림을 받을 수 없어 운영을 시작할 수 없습니다. 앱의 알림 권한을 켜도록 알려 주세요.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    await screen.findByRole("tab", { name: "개요" });
    expect(sent.some((s) => s.method === "PUT")).toBe(true);
  });

  it("1차와 2차에 같은 사람을 고르면 보내지 않고 알린다", async () => {
    const { sent } = await registerAndOpenAssignment();
    fireEvent.click(within(group("1차 담당자")).getByLabelText(/박○○ \(본인\)/));
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("1차와 2차에 같은 사람을 넣을 수 없습니다.")).toBeTruthy();
    expect(sent.some((s) => s.method === "PUT")).toBe(false);
  });
});
