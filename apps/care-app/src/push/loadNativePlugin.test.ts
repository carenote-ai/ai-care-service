import { describe, expect, it, vi } from "vitest";

// Capacitor 플러그인처럼 모든 속성을 네이티브 메서드로 보는 Proxy. `then`도 메서드로 보고 부르면 실패합니다.
const calls: string[] = [];
vi.mock("@capacitor/push-notifications", () => ({
  PushNotifications: new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === "then") {
          return () => {
            throw new Error('"PushNotifications.then()" is not implemented on android');
          };
        }
        return (...args: unknown[]) => {
          calls.push(String(prop));
          return Promise.resolve(prop === "addListener" ? { remove: () => Promise.resolve() } : { receive: "granted", args });
        };
      },
    },
  ),
}));

const { loadNativePlugin } = await import("./PushRegistrar.js");
const { loadNativePushPlugin } = await import("./nativePush.js");

describe("네이티브 푸시 플러그인 불러오기", () => {
  it("토큰 등록용 플러그인을 await해도 then을 부르지 않고, 메서드는 플러그인으로 넘깁니다", async () => {
    const plugin = await loadNativePlugin();
    await plugin.checkPermissions();
    await plugin.requestPermissions();
    await plugin.register();
    await plugin.addListener("registration", () => {});
    expect(calls).toEqual(["checkPermissions", "requestPermissions", "register", "addListener"]);
  });

  it("알림 수신용 플러그인을 await해도 then을 부르지 않고, 듣기를 플러그인으로 넘깁니다", async () => {
    calls.length = 0;
    const plugin = await loadNativePushPlugin();
    const handle = await plugin.addListener("pushNotificationReceived", () => {});
    await handle.remove();
    expect(calls).toEqual(["addListener"]);
  });
});
