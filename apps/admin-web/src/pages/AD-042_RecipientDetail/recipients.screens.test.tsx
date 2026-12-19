// 이슈 #91 완료 조건을 화면 흐름으로 확인합니다(`AD-040` 목록, `AD-041` 수정(새 등록은 #485에서 없앰), `AD-042` 상세의 기본 정보·배정 탭).
// 가짜 경로는 `testing/fake/recipients.ts`가 `FakeServer.on`으로 등록합니다.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../App";
import { createServices } from "../../services";
import { SessionProvider } from "../../session/SessionProvider";
import { FakeServer } from "../../testing/fakeServer";
import { installRecipientFakes, recipientDetail, RECIPIENT_ID, STAFF, type RecipientFakeOptions } from "../../testing/fake/recipients";

const [WORKER1, SOCIAL1, UNREACHABLE, OTHER_AGENCY] = STAFF as [(typeof STAFF)[0], (typeof STAFF)[0], (typeof STAFF)[0], (typeof STAFF)[0]];

/** 관리자로 로그인된 브라우저에서 `path`를 엽니다. */
function open(path: string, options: RecipientFakeOptions = {}) {
  const server = new FakeServer();
  server.signInFromOtherApp("TEST-A01");
  const state = installRecipientFakes(server, options);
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

afterEach(cleanup);

describe("AD-040 대상자 목록", () => {
  it("메뉴 '대상자'로 열리고, 목록 응답의 줄이 보이며 상세 주소는 보이지 않는다", async () => {
    open("/recipients");
    expect(await screen.findByRole("heading", { name: "대상자 목록" })).toBeTruthy();
    expect(await screen.findByRole("link", { name: "가상대상자01" })).toBeTruthy();
    expect(screen.getByText("TEST-R01")).toBeTruthy();
    expect(await screen.findByText("가상복지관")).toBeTruthy();
    expect(screen.queryByText(/가상아파트/)).toBeNull();
    const nav = screen.getByRole("navigation", { name: "관리자 메뉴" });
    expect(within(nav).getByRole("link", { name: "대상자" }).getAttribute("href")).toBe("/recipients");
  });

  it("주소 확인이 '아니오'로 남은 대상자에 '주소 확인 필요' 배지가 보인다", async () => {
    open("/recipients", { detail: recipientDetail({ addressCheckRequiredAt: "2026-12-08T10:00:00+09:00" }) });
    expect(await screen.findByText("주소 확인 필요")).toBeTruthy();
  });

  it("검색은 불러온 줄 안에서 이름·번호로 찾는다", async () => {
    open("/recipients");
    await screen.findByRole("link", { name: "가상대상자01" });
    fireEvent.change(screen.getByLabelText("검색"), { target: { value: "없는사람" } });
    expect(screen.getByText("찾는 대상자가 불러온 목록에 없습니다.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("검색"), { target: { value: "R01" } });
    expect(screen.getByRole("link", { name: "가상대상자01" })).toBeTruthy();
  });

  it("'등록' 버튼이 없다(등록은 사회복지사 care-app, 이슈 485)", async () => {
    open("/recipients");
    await screen.findByRole("link", { name: "가상대상자01" });
    expect(screen.queryByRole("button", { name: "등록" })).toBeNull();
    expect(screen.queryByRole("button", { name: "대상자 등록" })).toBeNull();
  });
});

describe("AD-041 대상자 수정", () => {
  it("기관 목록에 새로 등록된 기관이 소속 기관 선택에 보인다 (이슈 173 완료 조건 3)", async () => {
    const { server } = open(`/recipients/${RECIPIENT_ID}/edit`);
    const agency = (id: string, name: string) => ({ id, sido: "서울특별시", sigungu: "가상구", name, reportEmail: "a@example.test", phone: "02-000-0000" });
    server.on("GET", "/agencies", () =>
      new Response(
        JSON.stringify({ data: [agency("00000000-0000-4000-8000-0000000000e1", "가상 기존 기관"), agency("00000000-0000-4000-8000-0000000000e2", "가상 새 기관")], meta: { traceId: "t", nextCursor: null } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const group = await screen.findByRole("radiogroup", { name: "소속 기관 (필수)" });
    expect(within(group).getByLabelText("가상 새 기관 (가상구)")).toBeTruthy();
  });

  it("필수 항목을 비우고 저장하면 필드별 사유가 보이고 요청은 가지 않는다 (완료 조건 1)", async () => {
    const { server } = open(`/recipients/${RECIPIENT_ID}/edit`);
    const form = await screen.findByRole("form", { name: "대상자 수정" });
    for (const label of ["성명 (필수)", "주소 — 읍·면·동까지 (필수)", "상세 주소 (필수)"]) fireEvent.change(screen.getByLabelText(label), { target: { value: "" } });
    fireEvent.click(within(form).getByRole("button", { name: "저장" }));
    expect(await screen.findByText("입력값을 확인해 주세요. 표시한 항목을 고쳐야 저장됩니다.")).toBeTruthy();
    for (const label of ["성명 (필수)", "주소 — 읍·면·동까지 (필수)", "상세 주소 (필수)"]) {
      expect(screen.getByLabelText(label).getAttribute("aria-invalid"), label).toBe("true");
    }
    expect(sent(server, "PATCH", `/recipients/${RECIPIENT_ID}`)).toHaveLength(0);
  });

  it("서버가 400 필드별 사유를 주면 그 칸에 보인다", async () => {
    const { server } = open(`/recipients/${RECIPIENT_ID}/edit`);
    server.on("PATCH", `/recipients/${RECIPIENT_ID}`, () =>
      new Response(JSON.stringify({ error: { code: "VALIDATION_FAILED", message: "입력값을 확인해 주세요.", details: { fields: [{ field: "addressRegion", reason: "too_big" }] }, traceId: "t" } }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );
    fireEvent.change(await screen.findByLabelText("주소 — 읍·면·동까지 (필수)"), { target: { value: "서울 가상구 새동" } });
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("입력할 수 있는 길이를 넘었습니다.")).toBeTruthy();
    expect(screen.getByLabelText("주소 — 읍·면·동까지 (필수)").getAttribute("aria-invalid")).toBe("true");
  });

  it("수정 화면은 상세 주소를 감사 로그 안내와 함께 보이고, 바꾼 필드만 보낸다", async () => {
    const { server } = open(`/recipients/${RECIPIENT_ID}/edit`);
    expect(await screen.findByRole("form", { name: "대상자 수정" })).toBeTruthy();
    expect((screen.getByLabelText("상세 주소 (필수)") as HTMLInputElement).value).toBe("가상아파트 101동 1001호");
    expect(screen.getByText(/상세 주소 열람이 감사 로그에 남습니다/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("성명 (필수)"), { target: { value: "가상대상자01-고침" } });
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    await screen.findByRole("heading", { name: "대상자 상세" });
    expect(sent(server, "PATCH", `/recipients/${RECIPIENT_ID}`)[0]?.body).toEqual({ name: "가상대상자01-고침" });
  });

  it("'보호자 공유 알림' 선택이 없고, 비상연락망 아래에 알림이 보호자 계정으로 간다는 안내가 보이며, 저장 본문에 isGuardianAlertEnabled가 없다 (이슈 478)", async () => {
    const { server } = open(`/recipients/${RECIPIENT_ID}/edit`, { detail: recipientDetail({ isGuardianAlertEnabled: true }) });
    const form = await screen.findByRole("form", { name: "대상자 수정" });
    expect(within(form).queryByRole("radiogroup", { name: "보호자 공유 알림" })).toBeNull();
    expect(within(form).queryByText("보호자 공유 알림")).toBeNull();
    const contacts = within(form).getByRole("group", { name: "비상연락망" });
    expect(within(contacts).getByText("비상연락망은 기관용 보고서에만 씁니다. 사건 알림은 연결된 보호자 계정에 갑니다(대상자 상세 > 보호자 탭).")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("성명 (필수)"), { target: { value: "가상대상자01-고침" } });
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    await screen.findByRole("heading", { name: "대상자 상세" });
    const bodies = sent(server, "PATCH", `/recipients/${RECIPIENT_ID}`).map((r) => r.body as Record<string, unknown>);
    expect(bodies).toEqual([{ name: "가상대상자01-고침" }]);
    expect(bodies[0]).not.toHaveProperty("isGuardianAlertEnabled");
  });

  it("'주소 확인 필요'가 보이고, '주소 확인함'은 isAddressCheckResolved: true만 보낸다", async () => {
    const { server } = open(`/recipients/${RECIPIENT_ID}/edit`, { detail: recipientDetail({ addressCheckRequiredAt: "2026-12-08T10:00:00+09:00" }) });
    await screen.findByRole("form", { name: "대상자 수정" });
    expect(screen.getByText("주소 확인 필요")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "주소 확인함" }));
    expect(await screen.findByText("주소 확인을 기록했습니다.")).toBeTruthy();
    expect(screen.queryByText("주소 확인 필요")).toBeNull();
    expect(sent(server, "PATCH", `/recipients/${RECIPIENT_ID}`).map((r) => r.body)).toEqual([{ isAddressCheckResolved: true }]);
  });
});

describe("AD-041 대상자 수정 — 동의 철회·새 등록 경로 없음", () => {
  it("운영을 시작한 대상자의 동의일을 비워 서버가 withdrawal_not_supported로 거절하면 '필수 항목'이 아니라 그 사유가 보인다", async () => {
    const { server } = open(`/recipients/${RECIPIENT_ID}/edit`, { detail: recipientDetail({ status: "ACTIVE" }) });
    server.on("PATCH", `/recipients/${RECIPIENT_ID}`, () =>
      new Response(
        JSON.stringify({
          error: { code: "VALIDATION_FAILED", message: "입력값을 확인해 주세요.", details: { fields: [{ field: "collectionConsentedAt", reason: "withdrawal_not_supported" }] }, traceId: "t" },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      ),
    );
    fireEvent.change(await screen.findByLabelText("수집 동의일"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("운영을 시작한 대상자의 동의 철회는 아직 지원하지 않습니다. 동의일을 비우지 마세요.")).toBeTruthy();
    expect(screen.queryByText("필수 항목입니다.")).toBeNull();
    expect(sent(server, "PATCH", `/recipients/${RECIPIENT_ID}`).map((r) => r.body)).toEqual([{ collectionConsentedAt: null }]);
  });

  it("'/recipients/new' 주소는 등록 화면을 열지 않는다(이슈 485)", async () => {
    open("/recipients/new");
    await waitFor(() => expect(screen.queryByRole("form", { name: "대상자 등록" })).toBeNull());
    expect(screen.queryByRole("form", { name: "대상자 등록" })).toBeNull();
  });
});

describe("AD-042 대상자 상세 — 기본 정보", () => {
  it("상세 주소·전화번호·비상연락망·기저질환·생활환경은 보이지 않는다", async () => {
    open(`/recipients/${RECIPIENT_ID}`);
    expect(await screen.findByRole("heading", { name: "기본 정보" })).toBeTruthy();
    expect(screen.getByText("서울 가상구 가상동")).toBeTruthy();
    for (const hidden of [/가상아파트/, /010-0000-0001/, /가상가족/, /가상 기저질환/, /가상 생활환경/]) {
      expect(screen.queryByText(hidden)).toBeNull();
    }
  });

  it("서버가 잘못된 자동 신고 경고를 주면 건수와 함께 '카메라 위치를 확인하세요'가 보인다 (이슈 677)", async () => {
    open(`/recipients/${RECIPIENT_ID}`, { detail: recipientDetail({ falseAutoCallCount: 2, isFalseAutoCallWarning: true }) });
    expect(await screen.findByText("잘못된 119 신고 2건")).toBeTruthy();
    expect(screen.getByText("카메라 위치를 확인하세요.")).toBeTruthy();
  });

  it("경고 여부가 거짓이면 건수가 있어도 경고를 보이지 않는다(기준값은 서버만 앎, 이슈 677)", async () => {
    open(`/recipients/${RECIPIENT_ID}`, { detail: recipientDetail({ falseAutoCallCount: 1, isFalseAutoCallWarning: false }) });
    expect(await screen.findByRole("heading", { name: "기본 정보" })).toBeTruthy();
    expect(screen.queryByText(/잘못된 119 신고/)).toBeNull();
    expect(screen.queryByText("카메라 위치를 확인하세요.")).toBeNull();
  });

  it("감지 폰이 켜진 대상자를 운영 종료하려 하면 경고 확인 창이 뜨고, 확인해야 INACTIVE를 보낸다 (완료 조건 2)", async () => {
    const { server } = open(`/recipients/${RECIPIENT_ID}`, { detail: recipientDetail({ status: "ACTIVE", onlineDeviceCount: 2 }) });
    fireEvent.click(await screen.findByRole("button", { name: "운영 종료" }));
    const dialog = await screen.findByRole("dialog", { name: "감지 폰이 켜져 있습니다" });
    expect(within(dialog).getByText("감지 폰이 켜져 있습니다. 바꾸면 이 대상자의 낙상 기록을 받지 않습니다.")).toBeTruthy();
    expect(sent(server, "PATCH", `/recipients/${RECIPIENT_ID}`)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "운영 종료" }));
    expect(await screen.findByText("운영을 종료했습니다.")).toBeTruthy();
    expect(sent(server, "PATCH", `/recipients/${RECIPIENT_ID}`).map((r) => r.body)).toEqual([{ status: "INACTIVE" }]);
  });

  it("감지 폰이 꺼진 대상자도 운영 종료 전에 대상과 결과가 담긴 확인 창이 먼저 뜬다 (완료 조건 3)", async () => {
    const { server } = open(`/recipients/${RECIPIENT_ID}`, { detail: recipientDetail({ status: "ACTIVE", onlineDeviceCount: 0 }) });
    fireEvent.click(await screen.findByRole("button", { name: "운영 종료" }));
    const dialog = await screen.findByRole("dialog", { name: "운영을 종료할까요?" });
    expect(within(dialog).getByText(/대상: 가상대상자01 \(TEST-R01\)/)).toBeTruthy();
    expect(within(dialog).getByText(/결과:/)).toBeTruthy();
    expect(within(dialog).queryByText(/감지 폰이 켜져 있습니다/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "취소" }));
    expect(sent(server, "PATCH", `/recipients/${RECIPIENT_ID}`)).toHaveLength(0);
  });

  it("진행 중인 사건이 있어 서버가 거절하면 그 문구가 보인다", async () => {
    open(`/recipients/${RECIPIENT_ID}`, { detail: recipientDetail({ status: "ACTIVE" }), hasActiveIncident: true });
    fireEvent.click(await screen.findByRole("button", { name: "운영 종료" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "운영 종료" }));
    expect(await screen.findByText("진행 중인 사건이 있어 운영을 종료할 수 없습니다.")).toBeTruthy();
  });

  it("ACTIVE로 바꿀 수 없으면 빠진 조건이 목록으로 보이고 버튼이 막힌다 (완료 조건 5)", async () => {
    open(`/recipients/${RECIPIENT_ID}`, {
      detail: recipientDetail({ onlineDeviceCount: 0, healthConsentedAt: null }),
      assignments: [[UNREACHABLE.id, 1]],
    });
    const list = await screen.findByRole("list", { name: "빠진 조건" });
    expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "1·2차 담당자 배정",
      "1·2차 담당자의 긴급 알림 수신 가능",
      "사회복지사 배정",
      "켜져 있는(온라인) 감지 폰 1대 이상",
      "건강정보 처리 동의",
    ]);
    expect((screen.getByRole("button", { name: "운영 중으로 바꾸기" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("조건을 다 채웠는데 서버가 거절하면 서버가 준 빠진 조건을 보인다", async () => {
    const { server } = open(`/recipients/${RECIPIENT_ID}`, {
      assignments: [
        [WORKER1.id, 1],
        [SOCIAL1.id, 2],
      ],
      activationMissing: ["ONLINE_DEVICE"],
    });
    const button = await screen.findByRole("button", { name: "운영 중으로 바꾸기" });
    expect(screen.queryByRole("list", { name: "빠진 조건" })).toBeNull();
    fireEvent.click(button);
    const list = await screen.findByRole("list", { name: "서버가 알려 준 빠진 조건" });
    expect(within(list).getByText("켜져 있는(온라인) 감지 폰 1대 이상")).toBeTruthy();
    expect(sent(server, "PATCH", `/recipients/${RECIPIENT_ID}`).map((r) => r.body)).toEqual([{ status: "ACTIVE" }]);
  });
});

describe("AD-042 대상자 상세 — 배정", () => {
  it("담당자별 수신 가능 여부가 보이고, 수신 불가를 1차에 넣으면 경고가 보인다 (완료 조건 4)", async () => {
    open(`/recipients/${RECIPIENT_ID}?tab=assignments`, {
      assignments: [
        [WORKER1.id, 1],
        [SOCIAL1.id, 2],
        [UNREACHABLE.id, null],
      ],
    });
    const table = await screen.findByRole("table", { name: "배정된 담당자" });
    const rowOf = (name: string) => within(table).getByText(name).closest("tr")!;
    expect(within(rowOf("가상지원사1")).getByText("수신 가능")).toBeTruthy();
    expect(within(rowOf("가상지원사2")).getByText("수신 불가")).toBeTruthy();
    expect(screen.queryByText(/수신 불가인 담당자가/)).toBeNull();

    fireEvent.click(within(screen.getByRole("radiogroup", { name: "가상지원사2 알림 순서" })).getByLabelText("1차"));
    expect(await screen.findByText("수신 불가인 담당자가 1차에 있습니다")).toBeTruthy();
    // 1차는 한 명이라 원래 1차는 "없음"으로 돌아갑니다.
    expect((within(screen.getByRole("radiogroup", { name: "가상지원사1 알림 순서" })).getByLabelText("없음") as HTMLInputElement).checked).toBe(true);
  });

  it("담당자의 부재가 '부재 중'·'부재 예정'과 기간으로 보이고, 없는 담당자는 '-'다 (F-RCP-06, 이슈 194)", async () => {
    open(`/recipients/${RECIPIENT_ID}?tab=assignments`, {
      assignments: [
        [WORKER1.id, 1],
        [SOCIAL1.id, 2],
        [UNREACHABLE.id, null],
      ],
      absences: {
        [WORKER1.id]: { startsAt: "2026-12-20T09:00:00+09:00", endsAt: "2026-12-22T18:00:00+09:00", isActive: true },
        [SOCIAL1.id]: { startsAt: "2026-12-24T09:00:00+09:00", endsAt: "2026-12-25T18:00:00+09:00", isActive: false },
      },
    });
    const table = await screen.findByRole("table", { name: "배정된 담당자" });
    const rowOf = (name: string) => within(table).getByText(name).closest("tr")!;
    expect(within(rowOf("가상지원사1")).getByText("부재 중")).toBeTruthy();
    expect(within(rowOf("가상지원사1")).getByText("2026년 12월 20일 09:00 ~ 2026년 12월 22일 18:00")).toBeTruthy();
    expect(within(rowOf("가상복지사1")).getByText("부재 예정")).toBeTruthy();
    expect(within(rowOf("가상지원사2")).queryByText(/부재/)).toBeNull();
  });

  it("담당자 추가 창은 같은 기관의 활성 담당자만 보이고, 저장하면 전체 교체로 보낸 뒤 수신 가능 여부가 보인다", async () => {
    const { server } = open(`/recipients/${RECIPIENT_ID}?tab=assignments`, { assignments: [[WORKER1.id, 1]] });
    fireEvent.click(await screen.findByRole("button", { name: "담당자 추가" }));
    const dialog = await screen.findByRole("dialog", { name: "담당자 추가" });
    const list = await within(dialog).findByRole("list", { name: "추가할 수 있는 생활지원사" });
    expect(within(list).queryByText("가상지원사1")).toBeNull();
    expect(within(list).queryByText(OTHER_AGENCY.name)).toBeNull();
    fireEvent.click(within(dialog).getByRole("tab", { name: "사회복지사" }));
    fireEvent.click(within(within(dialog).getByRole("list", { name: "추가할 수 있는 사회복지사" })).getByRole("button", { name: "가상복지사1 추가" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "닫기" }));

    expect(screen.getByText("저장 후 확인")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "가상복지사1 알림 순서" })).getByLabelText("2차"));
    fireEvent.click(screen.getByRole("button", { name: "배정 저장" }));
    expect(await screen.findByText("배정을 저장했습니다.")).toBeTruthy();
    expect(sent(server, "PUT", `/recipients/${RECIPIENT_ID}/assignments`)[0]?.body).toEqual({
      assignments: [
        { userId: WORKER1.id, alertPriority: 1 },
        { userId: SOCIAL1.id, alertPriority: 2 },
      ],
    });
    expect(screen.queryByText("저장 후 확인")).toBeNull();
    expect(sent(server, "GET", "/users?status=ACTIVE&limit=100")).toHaveLength(1);
  });

  it("담당자 추가 창은 역할 탭마다 해당 역할 후보만 보이고, 이름 검색은 목록을 다시 받지 않고 거른다 (이슈 479)", async () => {
    const { server } = open(`/recipients/${RECIPIENT_ID}?tab=assignments`, { assignments: [[WORKER1.id, 1]] });
    fireEvent.click(await screen.findByRole("button", { name: "담당자 추가" }));
    const dialog = await screen.findByRole("dialog", { name: "담당자 추가" });
    // 처음에는 생활지원사 탭이고, 이미 배정된 사람(가상지원사1)·다른 기관·사회복지사는 보이지 않습니다.
    const workers = await within(dialog).findByRole("list", { name: "추가할 수 있는 생활지원사" });
    expect(within(dialog).getByRole("tab", { name: "생활지원사" }).getAttribute("aria-selected")).toBe("true");
    expect(within(workers).getAllByRole("listitem").map((li) => li.textContent)).toEqual([expect.stringContaining("가상지원사2")]);
    expect(within(workers).queryByText("가상복지사1")).toBeNull();
    // 이름 일부(앞뒤 공백 무시)를 넣으면 거르고, 맞는 사람이 없으면 검색 결과 없음 문구가 보입니다.
    const search = within(dialog).getByLabelText("이름 검색");
    fireEvent.change(search, { target: { value: "  지원사2 " } });
    expect(within(dialog).getByRole("button", { name: "가상지원사2 추가" })).toBeTruthy();
    fireEvent.change(search, { target: { value: "없는사람" } });
    expect(within(dialog).getByText("검색 결과가 없습니다.")).toBeTruthy();
    expect(within(dialog).queryByRole("list", { name: "추가할 수 있는 생활지원사" })).toBeNull();
    // 탭을 바꿔도 검색어는 남고, 사회복지사 탭에는 사회복지사만 보입니다.
    fireEvent.click(within(dialog).getByRole("tab", { name: "사회복지사" }));
    expect((within(dialog).getByLabelText("이름 검색") as HTMLInputElement).value).toBe("없는사람");
    expect(within(dialog).getByText("검색 결과가 없습니다.")).toBeTruthy();
    fireEvent.change(search, { target: { value: "복지사" } });
    const socials = within(dialog).getByRole("list", { name: "추가할 수 있는 사회복지사" });
    expect(within(socials).getByText("가상복지사1")).toBeTruthy();
    expect(within(socials).queryByText("가상지원사2")).toBeNull();
    // 담당자를 추가해도 고른 탭과 검색어는 그대로이고, 추가한 사람은 후보에서 빠져 빈 상태가 보입니다.
    fireEvent.click(within(socials).getByRole("button", { name: "가상복지사1 추가" }));
    expect(within(dialog).getByRole("tab", { name: "사회복지사" }).getAttribute("aria-selected")).toBe("true");
    expect((within(dialog).getByLabelText("이름 검색") as HTMLInputElement).value).toBe("복지사");
    expect(within(dialog).getByText("추가할 수 있는 사회복지사가 없습니다.")).toBeTruthy();
    // 창을 닫았다 다시 열면 처음 상태(생활지원사 탭, 빈 검색어)로 돌아옵니다.
    fireEvent.click(within(dialog).getByRole("button", { name: "닫기" }));
    fireEvent.click(screen.getByRole("button", { name: "담당자 추가" }));
    const reopened = await screen.findByRole("dialog", { name: "담당자 추가" });
    expect(within(reopened).getByRole("tab", { name: "생활지원사" }).getAttribute("aria-selected")).toBe("true");
    expect((within(reopened).getByLabelText("이름 검색") as HTMLInputElement).value).toBe("");
    // 검색하고 탭을 바꾸는 동안 후보 목록은 창을 열 때 한 번씩만 받았습니다(열기 2번 = 2번).
    expect(sent(server, "GET", "/users?status=ACTIVE&limit=100")).toHaveLength(2);
  });

  it("1·2차나 사회복지사가 빠지면 저장 전에 알려 주고 요청은 가지 않는다", async () => {
    const { server } = open(`/recipients/${RECIPIENT_ID}?tab=assignments`, {
      assignments: [
        [WORKER1.id, 1],
        [SOCIAL1.id, 2],
      ],
    });
    fireEvent.click(await screen.findByRole("button", { name: "가상복지사1 빼기" }));
    fireEvent.click(screen.getByRole("button", { name: "배정 저장" }));
    expect(await screen.findByText("2차 담당자를 정해 주세요.")).toBeTruthy();
    expect(screen.getByText("사회복지사를 1명 이상 배정해 주세요.")).toBeTruthy();
    expect(sent(server, "PUT", `/recipients/${RECIPIENT_ID}/assignments`)).toHaveLength(0);
  });

  it("서버가 409 ASSIGNMENT_CONFLICT를 주면 그 문구가 보인다", async () => {
    const { server } = open(`/recipients/${RECIPIENT_ID}?tab=assignments`, {
      assignments: [
        [WORKER1.id, 1],
        [SOCIAL1.id, 2],
      ],
    });
    server.on("PUT", `/recipients/${RECIPIENT_ID}/assignments`, () =>
      new Response(JSON.stringify({ error: { code: "ASSIGNMENT_CONFLICT", message: "1차와 2차 담당자는 서로 다른 사람이어야 합니다.", details: null, traceId: "t" } }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      }),
    );
    fireEvent.click(within(await screen.findByRole("radiogroup", { name: "가상지원사1 알림 순서" })).getByLabelText("2차"));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "가상복지사1 알림 순서" })).getByLabelText("1차"));
    fireEvent.click(screen.getByRole("button", { name: "배정 저장" }));
    expect(await screen.findByText("1차와 2차 담당자는 서로 다른 사람이어야 합니다.")).toBeTruthy();
  });

  it("다른 기관 담당자라고 서버가 400으로 답하면 이름과 함께 사유가 보인다", async () => {
    const { server } = open(`/recipients/${RECIPIENT_ID}?tab=assignments`, { assignments: [[WORKER1.id, 1]] });
    server.on("GET", "/users", () =>
      new Response(JSON.stringify({ data: [{ ...SOCIAL1, isAlertReachable: undefined, agencyId: "00000000-0000-4000-8000-0000000000d1", id: OTHER_AGENCY.id, name: OTHER_AGENCY.name, role: "SOCIAL_WORKER" }], meta: { traceId: "t", nextCursor: null } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "담당자 추가" }));
    const dialog = await screen.findByRole("dialog", { name: "담당자 추가" });
    fireEvent.click(await within(dialog).findByRole("tab", { name: "사회복지사" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: `${OTHER_AGENCY.name} 추가` }));
    fireEvent.click(within(dialog).getByRole("button", { name: "닫기" }));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: `${OTHER_AGENCY.name} 알림 순서` })).getByLabelText("2차"));
    fireEvent.click(screen.getByRole("button", { name: "배정 저장" }));
    expect(await screen.findByText(`${OTHER_AGENCY.name}님은 대상자와 다른 기관 소속입니다.`)).toBeTruthy();
  });
});
