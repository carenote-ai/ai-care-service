// @vitest-environment-options { "url": "https://admin.example.test" }
// 등록 QR은 https 출처에서만 만듭니다. 그래서 이 파일은 https 주소의 관리자 웹으로 돌립니다.
// 이슈 #169 완료 조건 가운데 관리자 화면 쪽(`AD-042` 대상자 폰 탭)을 흐름으로 확인합니다. 가짜 경로는 `testing/fake/recipientPhones.ts`입니다.
import { RecipientRegistrationQrPayload } from "@ai-care/contracts";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App";
import { recipientPhoneQrText, recipientPhoneServerUrl } from "../../features/devices/recipientPhoneQr";
import { createServices } from "../../services";
import { SessionProvider } from "../../session/SessionProvider";
import { FakeServer } from "../../testing/fakeServer";
import { installRecipientFakes, RECIPIENT_ID } from "../../testing/fake/recipients";
import { installRecipientPhoneFakes, phone, type PhoneFakeOptions } from "../../testing/fake/recipientPhones";

function open(options: PhoneFakeOptions = {}) {
  const server = new FakeServer();
  server.signInFromOtherApp("TEST-A01");
  installRecipientFakes(server);
  const state = installRecipientPhoneFakes(server, options);
  render(
    <MemoryRouter initialEntries={[`/recipients/${RECIPIENT_ID}?tab=recipient-phone`]}>
      <SessionProvider services={createServices(server.fetch, "/api/v1")}>
        <App />
      </SessionProvider>
    </MemoryRouter>,
  );
  return { server, state };
}

const sent = (server: FakeServer, method: string, path: string) => server.requests.filter((r) => r.method === method && r.path === path);
const CODE_PATH = `/recipients/${RECIPIENT_ID}/recipient-registration-codes`;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("AD-042 대상자 폰 탭", () => {
  it("등록한 폰이 없으면 안내를 보인다", async () => {
    open();
    expect(await screen.findByText("등록된 대상자 폰이 없습니다.")).toBeTruthy();
  });

  it("등록한 폰의 등록 시각·앱 버전·마지막 접속·상태를 보이고 토큰 관련 값은 없다", async () => {
    open({ phones: [phone(1, { lastSeenAt: "2026-12-17T01:00:00Z" }), phone(2, { status: "REVOKED", revokedAt: "2026-12-16T05:00:00Z", appVersion: "0.9.0" })] });
    const rows = await screen.findAllByRole("row");
    expect(rows).toHaveLength(3);
    expect(within(rows[1]!).getByText("사용 중")).toBeTruthy();
    expect(within(rows[1]!).getByText("1.0.0")).toBeTruthy();
    expect(within(rows[2]!).getByText("연결 끊김")).toBeTruthy();
    expect(within(rows[2]!).getByText("접속 기록 없음")).toBeTruthy();
    expect(within(rows[2]!).queryByRole("button", { name: /연결 끊기/ })).toBeNull();
    expect(document.body.textContent).not.toMatch(/token|jti/i);
  });

  it("등록 QR 만들기: QR에는 종류·서버 주소·코드만 들어 있고 코드는 글자로 보이지 않는다", async () => {
    const { server } = open();
    fireEvent.click(await screen.findByRole("button", { name: "등록 QR 만들기" }));
    const dialog = await screen.findByRole("dialog", { name: "대상자 폰 등록 QR" });
    expect(await within(dialog).findByRole("img", { name: "대상자 폰 등록 QR" })).toBeTruthy();
    expect(within(dialog).getByText("10분 0초 남음")).toBeTruthy();
    expect(sent(server, "POST", CODE_PATH)).toHaveLength(1);
    expect(dialog.textContent).not.toContain("test-only-recipient-code-1");
    // 탭과 같이 주소를 넘기지 않습니다. 이 파일의 페이지 주소(`https://admin.example.test`)에서 `admin.`을 뺀 care-app 출처가 들어갑니다.
    const text = recipientPhoneQrText("test-only-recipient-code-1")!;
    expect(RecipientRegistrationQrPayload.parse(JSON.parse(text))).toEqual({ kind: "RECIPIENT_PHONE", serverUrl: "https://example.test", code: "test-only-recipient-code-1" });
    expect(text).not.toMatch(/가상대상자|서울/);
  });

  it("폰이 등록되면 3초 안에 '등록 완료'로 바뀌고 목록에 새 폰이 보인다", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { state } = open();
    fireEvent.click(await screen.findByRole("button", { name: "등록 QR 만들기" }));
    const dialog = await screen.findByRole("dialog", { name: "대상자 폰 등록 QR" });
    await within(dialog).findByRole("img", { name: "대상자 폰 등록 QR" });
    state.register();
    await act(() => vi.advanceTimersByTimeAsync(3100));
    expect(await within(dialog).findByText("등록 완료")).toBeTruthy();
    fireEvent.click(within(dialog).getAllByRole("button", { name: "닫기" })[0]!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((await screen.findAllByRole("row")).length).toBe(2);
  });

  it("코드가 만료되면 QR을 지우고 새로 만들 수 있다", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    open({ ttlMs: 2000 });
    fireEvent.click(await screen.findByRole("button", { name: "등록 QR 만들기" }));
    const dialog = await screen.findByRole("dialog", { name: "대상자 폰 등록 QR" });
    await within(dialog).findByRole("img", { name: "대상자 폰 등록 QR" });
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(await within(dialog).findByText("QR이 만료됐습니다")).toBeTruthy();
    expect(within(dialog).queryByRole("img", { name: "대상자 폰 등록 QR" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "새로 만들기" })).toBeTruthy();
  });

  it("연결 끊기는 확인 창을 거치고, 취소하면 요청을 보내지 않는다", async () => {
    const { server, state } = open({ phones: [phone(1)] });
    const row = (await screen.findAllByRole("row"))[1]!;
    fireEvent.click(within(row).getByRole("button", { name: /연결 끊기/ }));
    const dialog = await screen.findByRole("dialog", { name: "연결 끊기" });
    expect(within(dialog).getByText("이 폰에서 도움 요청과 본인 확인을 할 수 없게 됩니다.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(server, "POST", `/recipient-devices/${state.phones[0]!.id}/revocation`)).toHaveLength(0);
  });

  it("확인하면 연결을 끊고 목록에 '연결 끊김'으로 보인다", async () => {
    const { server, state } = open({ phones: [phone(1)] });
    const row = (await screen.findAllByRole("row"))[1]!;
    fireEvent.click(within(row).getByRole("button", { name: /연결 끊기/ }));
    const dialog = await screen.findByRole("dialog", { name: "연결 끊기" });
    fireEvent.click(within(dialog).getByRole("button", { name: "연결 끊기" }));
    expect(await screen.findByText(/연결을 끊었습니다/)).toBeTruthy();
    expect(sent(server, "POST", `/recipient-devices/${state.phones[0]!.id}/revocation`)).toHaveLength(1);
    expect(await screen.findByText("연결 끊김")).toBeTruthy();
  });

  it("서버 주소가 https가 아니면 등록 QR을 만들지 않는다", () => {
    expect(recipientPhoneQrText("code", "http://localhost:5173")).toBeNull();
    expect(recipientPhoneQrText("code", "https://admin.example.test")).not.toBeNull();
  });

  it("운영 관리자 웹에서 만든 QR의 서버 주소는 care-app 출처다(이슈 1116)", () => {
    const serverUrl = recipientPhoneServerUrl("/api/v1", "https://admin.carenote-ai.cloud");
    expect(serverUrl).toBe("https://carenote-ai.cloud");
    expect(JSON.parse(recipientPhoneQrText("code", serverUrl)!)).toEqual({ kind: "RECIPIENT_PHONE", serverUrl: "https://carenote-ai.cloud", code: "code" });
  });

  it("호스트가 admin.으로 시작하지 않으면 API 출처 그대로다", () => {
    for (const origin of ["https://carenote-ai.cloud", "https://administrator.example.test", "https://my-admin.example.test", "https://example.test:8443"]) {
      expect(recipientPhoneServerUrl("/api/v1", origin)).toBe(origin);
    }
    expect(recipientPhoneServerUrl("https://api.example.test/api/v1", "https://admin.example.test")).toBe("https://api.example.test");
  });

  it("http 출처면 admin.으로 시작해도 QR을 만들지 않는다", () => {
    for (const origin of ["http://localhost:5174", "http://admin.example.test"]) {
      expect(recipientPhoneQrText("code", recipientPhoneServerUrl("/api/v1", origin))).toBeNull();
    }
  });
});
