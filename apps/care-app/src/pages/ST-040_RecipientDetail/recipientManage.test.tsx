// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://care.example.test/"}
// 이슈 #958: `ST-040`에서 배정된 담당자에게 내린 관리 동작(보호자 탭, 운영 종료, 감지 폰 이름 수정·폐기, 대상자 폰 구역).
// 등록 QR은 https 주소에서만 만들 수 있어 https 주소로 엽니다.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, renderApp, router, type Harness } from "../../testing/renderApp.js";

afterEach(cleanup);

const ASSIGNED = "10000000-0000-4000-8000-000000000001";
const CARE_WORKER = "TEST-S01";
const SOCIAL_WORKER = "TEST-W01";

async function open(loginId: string, tab?: string, harness?: Harness) {
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: loginId === SOCIAL_WORKER ? "대시보드" : "홈" });
  act(() => router.navigate!(`/recipients/${ASSIGNED}${tab ? `?tab=${tab}` : ""}`));
  await screen.findByText("81세 · 여성");
}

const dialog = () => screen.getByRole("dialog");

describe("ST-040 보호자 탭 (사회복지사, 이슈 958)", () => {
  it("생활지원사에게는 보호자 탭이 없고, 주소로 열어도 개요가 보인다", async () => {
    await open(CARE_WORKER, "guardians");
    expect(screen.queryByRole("tab", { name: "보호자" })).toBeNull();
    expect(await screen.findByRole("heading", { name: "담당자" })).toBeTruthy();
  });

  it("공유 알림을 켜고, 초대 코드를 만들면 코드와 만료 시각이 보이며, 취소는 확인 창을 거친다", async () => {
    await open(SOCIAL_WORKER);
    fireEvent.click(screen.getByRole("tab", { name: "보호자" }));
    expect(await screen.findByText("꺼짐")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "공유 알림 켜기" }));
    expect(await screen.findByText("공유 알림을 켰습니다.")).toBeTruthy();
    expect(await screen.findByText("켜짐")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "초대 코드 만들기" }));
    expect(await screen.findByText("초대 코드를 만들었습니다")).toBeTruthy();
    expect(screen.getByText(/^만료 시각:/)).toBeTruthy();
    const list = await screen.findByRole("list", { name: "초대 코드 목록" });
    fireEvent.click(within(list).getByRole("button", { name: /코드 취소$/ }));
    expect(within(dialog()).getByText(/이 코드로는 보호자가 가입할 수 없게 됩니다/)).toBeTruthy();
    fireEvent.click(within(dialog()).getByRole("button", { name: "코드 취소" }));
    expect(await screen.findByText("초대 코드를 취소했습니다.")).toBeTruthy();
    expect(await within(screen.getByRole("list", { name: "초대 코드 목록" })).findByText("취소됨")).toBeTruthy();
  });

  it("연결된 보호자를 확인 창을 거쳐 끊으면 목록에서 빠진다", async () => {
    await open(SOCIAL_WORKER, "guardians");
    const list = await screen.findByRole("list", { name: "연결된 보호자" });
    fireEvent.click(within(list).getByRole("button", { name: "가상보호자 연결 끊기" }));
    expect(within(dialog()).getByText(/보고서와 알림을 볼 수 없게 됩니다/)).toBeTruthy();
    fireEvent.click(within(dialog()).getByRole("button", { name: "연결 끊기" }));
    expect(await screen.findByText("가상보호자 보호자의 연결을 끊었습니다.")).toBeTruthy();
    expect(await screen.findByText("연결된 보호자가 없습니다.")).toBeTruthy();
  });
});

// 이슈 #478: 공유 알림은 연결된 보호자 계정에만 가므로 0명이면 켜지 못하게 합니다(부록 B 362번 `[제안]`).
describe("ST-040 보호자 탭 — 연결된 보호자가 없을 때의 공유 알림 (이슈 478)", () => {
  const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
  async function unlinkSeedGuardian() {
    const list = await screen.findByRole("list", { name: "연결된 보호자" });
    fireEvent.click(within(list).getByRole("button", { name: "가상보호자 연결 끊기" }));
    fireEvent.click(within(dialog()).getByRole("button", { name: "연결 끊기" }));
    expect(await screen.findByText("연결된 보호자가 없습니다.")).toBeTruthy();
  }
  /** 보호자 목록 요청만 `answer`로 바꾸는 시험 서버 */
  function harnessWithGuardians(answer: () => Promise<Response>) {
    const h: Harness = createHarness({
      fetch: (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
        return method === "GET" && /\/recipients\/[^/]+\/guardians$/.test(new URL(url, "http://x").pathname) ? answer() : h.server.fetch(input, init);
      },
    });
    return h;
  }

  it("보호자가 있으면 켤 수 있고, 0명·꺼짐이면 '켜기'가 비활성이며 안내가 보인다", async () => {
    await open(SOCIAL_WORKER, "guardians");
    await screen.findByRole("list", { name: "연결된 보호자" });
    expect(button("공유 알림 켜기").disabled).toBe(false);
    expect(screen.queryByText("보호자 계정을 연결한 뒤 켤 수 있습니다.")).toBeNull();
    await unlinkSeedGuardian();
    expect(await screen.findByText("보호자 계정을 연결한 뒤 켤 수 있습니다.")).toBeTruthy();
    expect(button("공유 알림 켜기").disabled).toBe(true);
    expect(screen.getByText("꺼짐")).toBeTruthy();
  });

  it("켜져 있는데 0명이 되면 값은 그대로 두고 경고를 보이며, '끄기'를 누를 수 있다", async () => {
    await open(SOCIAL_WORKER, "guardians");
    await screen.findByRole("list", { name: "연결된 보호자" });
    fireEvent.click(button("공유 알림 켜기"));
    expect(await screen.findByText("켜짐")).toBeTruthy();
    await unlinkSeedGuardian();
    expect(await screen.findByText("연결된 보호자가 없어 알림이 가지 않습니다.")).toBeTruthy();
    expect(screen.getByText("켜짐")).toBeTruthy();
    expect(button("공유 알림 끄기").disabled).toBe(false);
    fireEvent.click(button("공유 알림 끄기"));
    expect(await screen.findByText("공유 알림을 껐습니다.")).toBeTruthy();
    expect(await screen.findByText("꺼짐")).toBeTruthy();
    expect(button("공유 알림 켜기").disabled).toBe(true);
  });

  it("보호자 목록을 못 불러오면 '켜기'가 비활성이다", async () => {
    const failed = () => Promise.resolve(new Response(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "오류", details: null, traceId: "t" } }), { status: 500, headers: { "Content-Type": "application/json" } }));
    await open(SOCIAL_WORKER, "guardians", harnessWithGuardians(failed));
    expect(await screen.findByText("보호자 목록을 불러오지 못했습니다.", {}, { timeout: 5000 })).toBeTruthy();
    expect(button("공유 알림 켜기").disabled).toBe(true);
    expect(screen.queryByText("보호자 계정을 연결한 뒤 켤 수 있습니다.")).toBeNull();
  });

  it("보호자 목록을 불러오는 동안 '켜기'가 비활성이다", async () => {
    await open(SOCIAL_WORKER, "guardians", harnessWithGuardians(() => new Promise<Response>(() => {})));
    expect(await screen.findByText("꺼짐")).toBeTruthy();
    expect(button("공유 알림 켜기").disabled).toBe(true);
    expect(screen.queryByText("보호자 계정을 연결한 뒤 켤 수 있습니다.")).toBeNull();
  });
});

describe("ST-040 운영 종료 (사회복지사, 이슈 958)", () => {
  it("사회복지사에게만 '운영 종료'가 있고, 감지 폰이 켜져 있으면 확인 창에 경고가 보인다", async () => {
    await open(SOCIAL_WORKER);
    fireEvent.click(await screen.findByRole("button", { name: "운영 종료" }));
    expect(within(dialog()).getByText("감지 폰이 켜져 있습니다. 바꾸면 이 대상자의 낙상 기록을 받지 않습니다.")).toBeTruthy();
    fireEvent.click(within(dialog()).getByRole("button", { name: "운영 종료" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText(/운영을 종료할 수 없습니다/)).toBeNull();
  });

  it("생활지원사에게는 '운영 종료'가 없다", async () => {
    await open(CARE_WORKER);
    await screen.findByRole("heading", { name: "담당자" });
    expect(screen.queryByRole("button", { name: "운영 종료" })).toBeNull();
  });
});

describe("ST-040 기기 탭 관리 (생활지원사, 이슈 958)", () => {
  it("감지 폰 이름을 고치면 카드 제목이 바뀐다", async () => {
    await open(CARE_WORKER, "devices");
    fireEvent.click(await screen.findByRole("button", { name: "침실 · 안방 이름 수정" }));
    fireEvent.click(within(dialog()).getByRole("radio", { name: "주방" }));
    fireEvent.change(within(dialog()).getByLabelText("표시 이름"), { target: { value: "주방 입구" } });
    fireEvent.click(within(dialog()).getByRole("button", { name: "저장" }));
    expect(await screen.findByText("기기 이름을 고쳤습니다.")).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "주방 · 주방 입구" })).toBeTruthy();
  });

  it("감지 폰을 확인 창을 거쳐 폐기하면 '폐기됨'으로 바뀐다", async () => {
    await open(CARE_WORKER, "devices");
    fireEvent.click(await screen.findByRole("button", { name: "침실 · 안방 폐기" }));
    expect(within(dialog()).getByText(/다시 쓰려면 "기기 추가"로 새로 등록해야 합니다/)).toBeTruthy();
    fireEvent.click(within(dialog()).getByRole("button", { name: "폐기" }));
    expect(await screen.findByText(/기기를 폐기했습니다/)).toBeTruthy();
    const card = within((await screen.findByRole("heading", { name: "침실 · 안방" })).closest("section")!);
    expect(await card.findByText("폐기됨")).toBeTruthy();
    expect(card.queryByRole("button", { name: /폐기$/ })).toBeNull();
  });

  it("대상자 폰 구역에서 등록 QR을 만들면 QR과 남은 시간이 보인다", async () => {
    await open(CARE_WORKER, "devices");
    expect(await screen.findByText("등록된 대상자 폰이 없습니다.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "등록 QR 만들기" }));
    expect(await screen.findByRole("img", { name: "대상자 폰 등록 QR" })).toBeTruthy();
    expect(screen.getByText(/분 \d+초 남음/)).toBeTruthy();
  });

  it("사회복지사에게는 이름 수정·폐기·대상자 폰 구역이 없다", async () => {
    await open(SOCIAL_WORKER, "devices");
    await screen.findByRole("heading", { name: "침실 · 안방" });
    expect(screen.queryByRole("button", { name: /이름 수정$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /폐기$/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: "대상자 폰" })).toBeNull();
  });
});
