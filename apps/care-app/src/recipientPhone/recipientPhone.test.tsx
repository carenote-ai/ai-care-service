// 이슈 #169 완료 조건 가운데 대상자 폰(care-app) 쪽: QR 등록 → RC-010, 앱을 다시 켜도 로그인을 묻지 않음, 쓴·만료 코드 안내,
// 연결 끊김 → RC-001과 "다시 등록이 필요합니다", 푸시 토큰 등록. 서버는 가짜 fetch입니다. 토큰·코드는 모두 가상 값입니다.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import type { PushPlugin } from "../push/pushRegistration";
import { createServices } from "../services";
import { createDevRefreshTokenStore, type RefreshTokenStore } from "../session/refreshTokenStore";
import { SessionProvider } from "../session/SessionProvider";
import { RecipientPhonePushRegistrar } from "./RecipientPhonePushRegistrar";
import { RecipientPhoneProvider } from "./RecipientPhoneProvider";
import { RecipientPhoneSession, RegisterError } from "./phoneSession";
import type { QrScanner } from "./qrScanner";

const SERVER = "https://api.example.test";
const TOKEN = "test-only-recipient-device-token";
const AT = "2026-12-17T10:00:00+09:00";
const DEVICE_ID = "00000000-0000-4000-8000-000000000a01";

const envelope = (status: number, data: unknown) => new Response(JSON.stringify({ data, meta: { traceId: "t" } }), { status, headers: { "content-type": "application/json" } });
const failure = (status: number, code: string) =>
  new Response(JSON.stringify({ error: { code, message: "가상 오류", details: null, traceId: "00000000-0000-4000-8000-000000000000" } }), { status, headers: { "content-type": "application/json" } });

/** 가짜 서버: 코드 하나를 한 번만 받고, 끊으면(`revoked`) `me`와 그 밖의 요청이 401 `DEVICE_TOKEN_REVOKED`입니다. */
function fakeServer() {
  const state = { code: "good-code", used: false, expired: false, revoked: false, down: false, requests: [] as Array<{ method: string; path: string; auth: string | null; body: unknown }> };
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (state.down) throw new TypeError("network");
    const path = new URL(String(input)).pathname.replace("/api/v1", "");
    const method = init?.method ?? "GET";
    const auth = new Headers(init?.headers).get("Authorization");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    state.requests.push({ method, path, auth, body });
    if (method === "POST" && path === "/recipient-devices") {
      if (state.used || body.code !== state.code) return failure(409, state.expired || body.code !== state.code ? "REGISTRATION_CODE_EXPIRED" : "REGISTRATION_CODE_USED");
      if (state.expired) return failure(409, "REGISTRATION_CODE_EXPIRED");
      state.used = true;
      return envelope(201, { recipientDeviceId: DEVICE_ID, recipientDeviceToken: TOKEN, serverTime: AT });
    }
    if (auth !== `Bearer ${TOKEN}`) return failure(401, "AUTH_TOKEN_INVALID");
    if (state.revoked) return failure(401, "DEVICE_TOKEN_REVOKED");
    if (method === "GET" && path === "/recipient-devices/me") return envelope(200, { recipientDeviceId: DEVICE_ID, status: "ACTIVE", registeredAt: AT, serverTime: AT, helpRequest: null, selfCheck: null });
    if (method === "POST" && path === "/push-tokens") return envelope(201, { pushTokenId: "00000000-0000-4000-8000-000000000b01" });
    return failure(404, "RESOURCE_NOT_FOUND");
  }) as typeof fetch;
  return { state, fetch: fetchFn };
}

const qrOf = (code: string, serverUrl = SERVER) => JSON.stringify({ kind: "RECIPIENT_PHONE", serverUrl, code });
const memoryStore = (): RefreshTokenStore => {
  let value: string | null = null;
  return { get: () => value, set: (t) => void (value = t), clear: () => void (value = null) };
};
const scannerOf = (text: string | null): QrScanner => ({ isSupported: () => true, scan: async () => text });

function sessionOf(server: ReturnType<typeof fakeServer>, store: RefreshTokenStore) {
  return new RecipientPhoneSession({ baseUrl: `${SERVER}/api/v1`, serverOrigin: SERVER, fetch: server.fetch, appVersion: "1.0.0", store });
}

function mount(phone: RecipientPhoneSession, path = "/", scanner?: QrScanner) {
  const services = createServices({ fetch: (async () => failure(401, "AUTH_TOKEN_INVALID")) as typeof fetch, refreshTokenStore: memoryStore() });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <RecipientPhoneProvider session={phone}>
          <SessionProvider services={services}>
            <App recipientScanner={scanner} />
          </SessionProvider>
        </RecipientPhoneProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("대상자 폰 세션", () => {
  it("QR로 등록하면 토큰을 저장하고 registered가 된다. 코드는 한 번만 쓴다", async () => {
    const server = fakeServer();
    const store = memoryStore();
    const phone = sessionOf(server, store);
    expect(phone.getStatus()).toBe("unregistered");
    await phone.register(qrOf("good-code"));
    expect(phone.getStatus()).toBe("registered");
    expect(store.get()).toBe(TOKEN);
    const post = server.state.requests.find((r) => r.path === "/recipient-devices")!;
    expect(post.auth).toBeNull();
    expect(post.body).toEqual({ code: "good-code", fcmToken: null, appVersion: "1.0.0" });
    await expect(phone.register(qrOf("good-code"))).rejects.toMatchObject({ reason: "USED" });
  });

  it("앱을 다시 켜도(같은 저장소로 새 세션) 등록 상태가 유지된다", async () => {
    const server = fakeServer();
    const store = memoryStore();
    await sessionOf(server, store).register(qrOf("good-code"));
    expect(sessionOf(server, store).getStatus()).toBe("registered");
  });

  it("만료된 코드와 서버에 닿지 못할 때의 사유를 나눈다", async () => {
    const server = fakeServer();
    server.state.expired = true;
    await expect(sessionOf(server, memoryStore()).register(qrOf("good-code"))).rejects.toMatchObject({ reason: "EXPIRED" });
    server.state.down = true;
    await expect(sessionOf(server, memoryStore()).register(qrOf("good-code"))).rejects.toMatchObject({ reason: "UNREACHABLE" });
  });

  it("대상자 폰 QR이 아니거나 다른 서버의 QR이면 코드를 보내지 않는다", async () => {
    const server = fakeServer();
    const phone = sessionOf(server, memoryStore());
    await expect(phone.register("not json")).rejects.toMatchObject({ reason: "NOT_RECIPIENT_QR" });
    await expect(phone.register(JSON.stringify({ serverUrl: SERVER, code: "good-code" }))).rejects.toBeInstanceOf(RegisterError); // 감지 기기 QR(kind 없음)
    await expect(phone.register(qrOf("good-code", "https://other.example.test"))).rejects.toMatchObject({ reason: "OTHER_SERVER" });
    expect(server.state.requests).toHaveLength(0);
  });

  it("연결이 끊긴 폰은 check에서 토큰을 지우고 revoked가 된다. 서버에 닿지 못하면 등록을 지우지 않는다", async () => {
    const server = fakeServer();
    const store = memoryStore();
    const phone = sessionOf(server, store);
    await phone.register(qrOf("good-code"));
    server.state.down = true;
    expect(await phone.check()).toBe(false);
    expect(phone.getStatus()).toBe("registered");
    server.state.down = false;
    server.state.revoked = true;
    expect(await phone.check()).toBe(false);
    expect(phone.getStatus()).toBe("revoked");
    expect(store.get()).toBeNull();
  });
});

describe("RC-001·RC-010 화면", () => {
  it("RC-001에서 QR을 찍으면 RC-010이 열리고, 로그인 화면을 거치지 않는다", async () => {
    const server = fakeServer();
    mount(sessionOf(server, memoryStore()), "/recipient/register", scannerOf(qrOf("good-code")));
    expect(screen.getByRole("heading", { name: "담당자나 관리자가 준 QR을 찍어 주세요" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "QR 찍기" }));
    expect(await screen.findByText("도움이 필요하면 버튼을 3초 동안 누르세요")).toBeTruthy();
    expect(screen.queryByText(/비밀번호/)).toBeNull();
  });

  it("새 폰은 로그인 화면의 '대상자 폰 등록(QR)'으로 RC-001에 들어가고, 로그인으로 돌아갈 수 있다 (이슈 1074)", async () => {
    mount(sessionOf(fakeServer(), memoryStore()), "/login", scannerOf(qrOf("good-code")));
    fireEvent.click(await screen.findByRole("link", { name: "대상자 폰 등록(QR)" }));
    expect(await screen.findByRole("heading", { name: "담당자나 관리자가 준 QR을 찍어 주세요" })).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "담당자·보호자 로그인으로 돌아가기" }));
    expect(await screen.findByRole("button", { name: "로그인" })).toBeTruthy();
  });

  it("앱을 다시 켜면(시작 화면) 로그인을 묻지 않고 RC-010으로 간다", async () => {
    const server = fakeServer();
    const store = memoryStore();
    await sessionOf(server, store).register(qrOf("good-code"));
    mount(sessionOf(server, store), "/");
    expect(await screen.findByText("도움이 필요하면 버튼을 3초 동안 누르세요")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /로그인/ })).toBeNull();
  });

  it("쓴 코드·만료된 코드·서버 연결 실패는 각각 안내가 보이고 RC-001에 머문다", async () => {
    const server = fakeServer();
    const phone = sessionOf(server, memoryStore());
    server.state.used = true;
    mount(phone, "/recipient/register", scannerOf(qrOf("good-code")));
    fireEvent.click(screen.getByRole("button", { name: "QR 찍기" }));
    expect(await screen.findByText("이미 사용한 코드입니다. 담당자나 관리자에게 새 QR을 받아 주세요.")).toBeTruthy();
    server.state.used = false;
    server.state.expired = true;
    fireEvent.click(screen.getByRole("button", { name: "QR 찍기" }));
    expect(await screen.findByText("만료된 코드입니다. 담당자나 관리자에게 새 QR을 받아 주세요.")).toBeTruthy();
    server.state.down = true;
    fireEvent.click(screen.getByRole("button", { name: "QR 찍기" }));
    expect(await screen.findByText("서버에 연결할 수 없습니다. 연결을 확인하고 다시 찍어 주세요.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "담당자나 관리자가 준 QR을 찍어 주세요" })).toBeTruthy();
  });

  it("관리자가 연결을 끊으면 RC-010이 RC-001로 돌아가 '다시 등록이 필요합니다'를 보인다", async () => {
    const server = fakeServer();
    const store = memoryStore();
    await sessionOf(server, store).register(qrOf("good-code"));
    server.state.revoked = true;
    mount(sessionOf(server, store), "/recipient");
    expect(await screen.findByText("다시 등록이 필요합니다.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "담당자나 관리자가 준 QR을 찍어 주세요" })).toBeTruthy();
    // 연결이 끊겨 돌아온 대상자 폰에는 로그인으로 가는 길을 두지 않습니다.
    expect(screen.queryByRole("link", { name: "담당자·보호자 로그인으로 돌아가기" })).toBeNull();
    expect(store.get()).toBeNull();
  });

  it("QR을 읽을 수 없는 기기에서는 안내를 보이고 버튼을 막는다", () => {
    const server = fakeServer();
    mount(sessionOf(server, memoryStore()), "/recipient/register", { isSupported: () => false, scan: async () => null });
    expect(screen.getByText("이 폰에서는 QR을 읽을 수 없습니다. 담당자나 관리자에게 문의해 주세요.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "QR 찍기" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("대상자 폰 푸시 토큰", () => {
  it("등록한 폰은 알림 권한을 묻고 대상자 폰 토큰으로 푸시 토큰을 등록한다", async () => {
    const server = fakeServer();
    const phone = sessionOf(server, memoryStore());
    await phone.register(qrOf("good-code"));
    let onToken: ((token: { value: string }) => void) | null = null;
    const plugin: PushPlugin = {
      checkPermissions: async () => ({ receive: "granted" }),
      requestPermissions: async () => ({ receive: "granted" }),
      register: async () => undefined,
      addListener: async (_event, listener) => {
        onToken = listener;
        return { remove: async () => undefined };
      },
    };
    render(
      <RecipientPhoneProvider session={phone}>
        <RecipientPhonePushRegistrar loadPlugin={async () => plugin} platform="ANDROID" />
      </RecipientPhoneProvider>,
    );
    await waitFor(() => expect(onToken).not.toBeNull());
    await act(async () => onToken!({ value: "fcm-test-only-token" }));
    await waitFor(() => expect(server.state.requests.some((r) => r.path === "/push-tokens")).toBe(true));
    const push = server.state.requests.find((r) => r.path === "/push-tokens")!;
    expect(push.auth).toBe(`Bearer ${TOKEN}`);
    expect(push.body).toMatchObject({ fcmToken: "fcm-test-only-token", platform: "ANDROID" });
  });

  it("등록하지 않은 폰은 푸시 토큰을 등록하지 않는다", async () => {
    const server = fakeServer();
    const phone = sessionOf(server, memoryStore());
    const loadPlugin = vi.fn(async () => ({}) as PushPlugin);
    render(
      <RecipientPhoneProvider session={phone}>
        <RecipientPhonePushRegistrar loadPlugin={loadPlugin} platform="ANDROID" />
      </RecipientPhoneProvider>,
    );
    await act(async () => undefined);
    expect(loadPlugin).not.toHaveBeenCalled();
  });
});

describe("저장소 키", () => {
  it("대상자 폰 토큰은 갱신 토큰과 다른 키에 둔다", () => {
    const storage = window.localStorage;
    createDevRefreshTokenStore(storage, "cn.dev.recipientDeviceToken").set("a");
    createDevRefreshTokenStore(storage).set("b");
    expect(createDevRefreshTokenStore(storage, "cn.dev.recipientDeviceToken").get()).toBe("a");
    expect(createDevRefreshTokenStore(storage).get()).toBe("b");
    storage.clear();
  });
});
