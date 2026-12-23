// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://care.example.test/"}
// 이슈 #658: `ST-040` 기기 탭의 "기기 추가"(등록 QR). 등록 QR은 https 주소에서만 만들 수 있어 따로 둡니다.
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";

afterEach(cleanup);

async function openDevices(loginId: string) {
  renderApp("/");
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: loginId === "TEST-W01" ? "대시보드" : "홈" });
  act(() => router.navigate!("/recipients/10000000-0000-4000-8000-000000000001?tab=devices"));
  await screen.findByRole("heading", { name: "침실 · 안방" });
}

describe("ST-040 기기 추가", () => {
  it("생활지원사가 위치와 표시 이름을 넣고 만들면 QR과 남은 시간이 보인다", async () => {
    await openDevices("TEST-S01");
    fireEvent.click(screen.getByRole("button", { name: "기기 추가" }));
    fireEvent.click(await screen.findByRole("radio", { name: "주방" }));
    fireEvent.change(screen.getByLabelText("표시 이름"), { target: { value: "주방 입구" } });
    fireEvent.click(screen.getByRole("button", { name: "QR 만들기" }));
    expect(await screen.findByRole("img", { name: "기기 등록 QR" })).toBeTruthy();
    expect(screen.getByText(/분 \d+초 남음/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "새로 만들기" })).toBeTruthy();
    // 등록 주체 안내는 사회복지사에게만 보입니다(#1097).
    expect(screen.queryByText("기기와 대상자 폰은 1차 생활지원사가 등록합니다.")).toBeNull();
  });

  it("사회복지사에게는 '기기 추가'가 없다", async () => {
    await openDevices("TEST-W01");
    expect(screen.queryByRole("button", { name: "기기 추가" })).toBeNull();
  });

  it("사회복지사에게는 기기를 누가 등록하는지 안내가 보인다", async () => {
    await openDevices("TEST-W01");
    expect(screen.getByText("기기와 대상자 폰은 1차 생활지원사가 등록합니다.")).toBeTruthy();
  });
});

describe("ST-040 기기 탭의 404", () => {
  it("배정이 빠져 기기 목록이 404면 다시 시도 대신 볼 수 없음을 보인다", async () => {
    const harness = createHarness();
    const gone = createHarness({
      server: harness.server,
      cookieJar: harness.cookieJar,
      fetch: (input, init) => {
        if (String(input instanceof Request ? input.url : input).includes("/devices")) {
          return Promise.resolve(new Response(JSON.stringify({ error: { code: "RESOURCE_NOT_FOUND", message: "찾을 수 없습니다." } }), { status: 404, headers: { "Content-Type": "application/json" } }));
        }
        return harness.server.fetch(input, init);
      },
    });
    renderApp("/", gone);
    fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-S01" } });
    fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "로그인" }));
    await screen.findByRole("heading", { name: "홈" });
    act(() => router.navigate!("/recipients/10000000-0000-4000-8000-000000000001?tab=devices"));
    expect(await screen.findByText("이 내용을 볼 수 없습니다")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /다시 시도/ })).toBeNull();
  });
});
