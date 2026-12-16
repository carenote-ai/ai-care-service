// 푸시 토큰 등록 흐름(#97 중간발표 범위): 권한을 묻고, 허용하면 토큰을 등록하고, 토큰이 바뀌면 다시 등록하고, 거부하면 등록하지 않는다.
import type { PushTokenRegisterRequest } from "@ai-care/contracts";
import { describe, expect, it, vi } from "vitest";
import { startPushRegistration, type PushPlugin } from "./pushRegistration.js";

function fakePlugin(options: { check: string; request?: string }) {
  let listener: ((t: { value: string }) => void) | null = null;
  const remove = vi.fn(async () => {});
  const plugin: PushPlugin = {
    checkPermissions: vi.fn(async () => ({ receive: options.check })),
    requestPermissions: vi.fn(async () => ({ receive: options.request ?? "denied" })),
    register: vi.fn(async () => {}),
    addListener: vi.fn(async (_event, cb) => {
      listener = cb;
      return { remove };
    }),
  };
  return { plugin, remove, emit: (value: string) => listener?.({ value }) };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("startPushRegistration", () => {
  it("권한이 이미 허용돼 있으면 묻지 않고 토큰을 등록한다", async () => {
    const f = fakePlugin({ check: "granted" });
    const sent: PushTokenRegisterRequest[] = [];
    await startPushRegistration({ plugin: f.plugin, platform: "ANDROID", registerToken: async (b) => void sent.push(b) });
    expect(f.plugin.requestPermissions).not.toHaveBeenCalled();
    expect(f.plugin.register).toHaveBeenCalledTimes(1);
    f.emit("fcm-test-1");
    await flush();
    expect(sent).toEqual([{ fcmToken: "fcm-test-1", platform: "ANDROID", isNotificationEnabled: true, isEmergencyChannelEnabled: true }]);
  });

  it("권한을 아직 묻지 않았으면(prompt) 묻고, 허용하면 등록한다", async () => {
    const f = fakePlugin({ check: "prompt", request: "granted" });
    const registerToken = vi.fn(async () => {});
    await startPushRegistration({ plugin: f.plugin, platform: "ANDROID", registerToken });
    expect(f.plugin.requestPermissions).toHaveBeenCalledTimes(1);
    f.emit("fcm-test-1");
    await flush();
    expect(registerToken).toHaveBeenCalledTimes(1);
  });

  it("권한을 거부하면 토큰을 만들지도 등록하지도 않는다", async () => {
    for (const f of [fakePlugin({ check: "prompt", request: "denied" }), fakePlugin({ check: "denied" })]) {
      const registerToken = vi.fn(async () => {});
      await startPushRegistration({ plugin: f.plugin, platform: "ANDROID", registerToken });
      expect(f.plugin.register).not.toHaveBeenCalled();
      expect(f.plugin.addListener).not.toHaveBeenCalled();
      expect(registerToken).not.toHaveBeenCalled();
    }
  });

  it("토큰이 바뀌면(registration 이벤트가 또 오면) 다시 등록한다", async () => {
    const f = fakePlugin({ check: "granted" });
    const registerToken = vi.fn(async () => {});
    await startPushRegistration({ plugin: f.plugin, platform: "ANDROID", registerToken });
    f.emit("fcm-old");
    f.emit("fcm-new");
    await flush();
    expect(registerToken.mock.calls.map((c) => (c as unknown as [PushTokenRegisterRequest])[0].fcmToken)).toEqual(["fcm-old", "fcm-new"]);
  });

  it("멈추면 듣기를 지우고 그 뒤의 토큰은 등록하지 않는다", async () => {
    const f = fakePlugin({ check: "granted" });
    const registerToken = vi.fn(async () => {});
    const stop = await startPushRegistration({ plugin: f.plugin, platform: "ANDROID", registerToken });
    stop();
    f.emit("fcm-late");
    await flush();
    expect(f.remove).toHaveBeenCalledTimes(1);
    expect(registerToken).not.toHaveBeenCalled();
  });

  it("서버 등록이 실패해도 던지지 않고, 오류에 토큰 값이 새지 않는다", async () => {
    const f = fakePlugin({ check: "granted" });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    await startPushRegistration({
      plugin: f.plugin,
      platform: "ANDROID",
      registerToken: async () => {
        throw new Error("network");
      },
    });
    f.emit("fcm-test-1");
    await flush();
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe("등록 본문의 알림 설정", () => {
  it("플러그인은 granted여도 폰 알림이 꺼져 있으면 꺼짐으로 등록한다 (Android 12 이하)", async () => {
    const f = fakePlugin({ check: "granted" });
    const sent: PushTokenRegisterRequest[] = [];
    await startPushRegistration({
      plugin: f.plugin,
      platform: "ANDROID",
      registerToken: async (b) => void sent.push(b),
      readAlertSettings: async () => ({ notifications: false, emergencyChannel: true }),
    });
    f.emit("fcm-test-1");
    await flush();
    expect(sent).toEqual([{ fcmToken: "fcm-test-1", platform: "ANDROID", isNotificationEnabled: false, isEmergencyChannelEnabled: true }]);
  });
});
