// CM-040 권한 설정, 홈 경고 배너, 설정 보고, 로그아웃 때 `pushTokenId` (이슈 #97 완료 조건). 폰 설정은 가짜입니다.
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/index.js";
import { PushSettingsReporter } from "../push/PushSettingsReporter.js";
import { SessionProvider } from "../session/SessionProvider.js";
import { createHarness, fakeDevicePermissions, renderApp } from "../testing/renderApp.js";
import { needsPermissionSetup } from "./steps.js";

afterEach(cleanup);

async function logIn(loginId: string) {
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
}

describe("needsPermissionSetup", () => {
  const all = { notifications: true, emergencyChannel: true, batteryExempt: true, dndAllowed: true };

  it("담당자는 셋 중 하나라도 빠지면 필요하고, 보호자는 알림만 봅니다", () => {
    expect(needsPermissionSetup("CARE_WORKER", all)).toBe(false);
    expect(needsPermissionSetup("CARE_WORKER", { ...all, dndAllowed: false })).toBe(true);
    expect(needsPermissionSetup("SOCIAL_WORKER", { ...all, emergencyChannel: false })).toBe(true);
    expect(needsPermissionSetup("GUARDIAN", { ...all, batteryExempt: false, dndAllowed: false })).toBe(false);
    expect(needsPermissionSetup("GUARDIAN", { ...all, notifications: false })).toBe(true);
    expect(needsPermissionSetup("CARE_WORKER", null)).toBe(false);
  });
});

describe("CM-040 권한 설정", () => {
  it("설정이 안 된 담당자는 로그인 뒤 CM-040으로 가고, 셋을 마치면 '홈으로'가 됩니다", async () => {
    const device = fakeDevicePermissions();
    renderApp("/", createHarness({ devicePermissions: device }));
    await logIn("TEST-S01");
    expect(await screen.findByRole("heading", { name: "권한 설정" })).toBeTruthy();
    for (const name of ["알림 설정하기", "절전 모드 제외 설정하기", "방해 금지 중 긴급 알림 허용 설정하기"]) {
      fireEvent.click(await screen.findByRole("button", { name }));
    }
    fireEvent.click(await screen.findByRole("button", { name: "홈으로" }));
    expect(await screen.findByRole("heading", { name: "홈" })).toBeTruthy();
    expect(device.requests).toEqual(["notifications", "battery", "dnd"]);
    expect(screen.queryByText("긴급 알림을 받을 수 없습니다")).toBeNull();
  });

  it("'나중에'를 누르면 홈에 경고 배너가 남고, 배너에서 다시 요청할 수 있습니다", async () => {
    renderApp("/", createHarness({ devicePermissions: fakeDevicePermissions() }));
    await logIn("TEST-S01");
    fireEvent.click(await screen.findByRole("button", { name: "나중에" }));
    expect(await screen.findByText("긴급 알림을 받을 수 없습니다")).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "권한 설정하기" }));
    expect(await screen.findByRole("button", { name: "알림 설정하기" })).toBeTruthy();
  });

  it("앱이 앞으로 돌아오면 바뀐 설정을 다시 읽어 배너를 띄웁니다", async () => {
    const device = fakeDevicePermissions({ notifications: true, batteryExempt: true, dndAllowed: true });
    renderApp("/", createHarness({ devicePermissions: device }));
    await logIn("TEST-S01");
    expect(await screen.findByRole("heading", { name: "홈" })).toBeTruthy();
    expect(screen.queryByText("긴급 알림을 받을 수 없습니다")).toBeNull();
    device.value.notifications = false;
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(await screen.findByText("긴급 알림을 받을 수 없습니다")).toBeTruthy();
  });
});

describe("사회복지사 홈", () => {
  it("'나중에'를 누르면 자리 화면에도 경고 배너가 남습니다", async () => {
    renderApp("/", createHarness({ devicePermissions: fakeDevicePermissions() }));
    await logIn("TEST-W01");
    fireEvent.click(await screen.findByRole("button", { name: "나중에" }));
    expect(await screen.findByText("긴급 알림을 받을 수 없습니다")).toBeTruthy();
  });
});

describe("설정 보고와 로그아웃", () => {
  async function reporter(update: () => Promise<void>) {
    const device = fakeDevicePermissions({ notifications: false });
    const h = createHarness({ devicePermissions: device });
    await h.services.session.login("TEST-S01", "x");
    h.services.pushTokenStore.set("token-row-1");
    const updatePushToken = vi.fn(update);
    const services = { ...h.services, api: { ...h.services.api, updatePushToken } };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionProvider services={services}>
          <PushSettingsReporter />
        </SessionProvider>
      </QueryClientProvider>,
    );
    return { updatePushToken, store: h.services.pushTokenStore, device };
  }

  it("앱을 열 때 알림이 꺼져 있으면 꺼짐으로 보고합니다", async () => {
    const s = await reporter(async () => {});
    await waitFor(() => expect(s.updatePushToken).toHaveBeenCalledWith("token-row-1", { isNotificationEnabled: false, isEmergencyChannelEnabled: true }));
  });

  it("서버에 그 토큰이 없으면(404) 저장한 ID를 지웁니다", async () => {
    const s = await reporter(async () => {
      throw new ApiError("RESOURCE_NOT_FOUND", "없음", 404, null, null);
    });
    await waitFor(() => expect(s.store.get()).toBeNull());
  });

  it("로그아웃 요청에 pushTokenId를 싣고 지웁니다", async () => {
    const h = createHarness();
    const logout = vi.spyOn(h.services.session, "logout");
    renderApp("/me", h);
    await logIn("TEST-S01");
    h.services.pushTokenStore.set("token-row-2");
    fireEvent.click(await screen.findByRole("button", { name: "로그아웃" }));
    const confirm = screen.queryAllByRole("button", { name: "로그아웃" });
    if (confirm.length > 1) fireEvent.click(confirm[confirm.length - 1]!);
    await waitFor(() => expect(logout).toHaveBeenCalledWith("token-row-2"));
    await waitFor(() => expect(h.services.pushTokenStore.get()).toBeNull());
  });
});
