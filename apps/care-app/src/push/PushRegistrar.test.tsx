// 로그인한 담당자·보호자 폰에서만 알림 권한을 묻고 토큰을 등록한다. PC 브라우저(껍데기 아님)에서는 아무것도 하지 않는다.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionProvider } from "../session/SessionProvider.js";
import { createHarness } from "../testing/renderApp.js";
import { PushRegistrar } from "./PushRegistrar.js";
import type { PushPlugin } from "./pushRegistration.js";

afterEach(cleanup);

function fakePlugin(receive = "granted") {
  let listener: ((t: { value: string }) => void) | null = null;
  const plugin: PushPlugin = {
    checkPermissions: vi.fn(async () => ({ receive })),
    requestPermissions: vi.fn(async () => ({ receive })),
    register: vi.fn(async () => {}),
    addListener: vi.fn(async (_e, cb) => {
      listener = cb;
      return { remove: async () => {} };
    }),
  };
  return { plugin, emit: (v: string) => listener?.({ value: v }) };
}

async function setup(options: { platform: "ANDROID" | null; login: boolean; receive?: string }) {
  const h = createHarness();
  if (options.login) await h.services.session.login("TEST-S01", "x");
  const registered: unknown[] = [];
  const services = { ...h.services, api: { ...h.services.api, registerPushToken: vi.fn(async (b: unknown) => (registered.push(b), { pushTokenId: "id" })) } };
  const fake = fakePlugin(options.receive);
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <SessionProvider services={services as typeof h.services}>
        <PushRegistrar loadPlugin={async () => fake.plugin} platform={options.platform} />
      </SessionProvider>
    </QueryClientProvider>,
  );
  return { ...fake, registered, view };
}

describe("PushRegistrar", () => {
  it("껍데기에서 로그인한 담당자가 허용하면 토큰을 등록한다", async () => {
    const s = await setup({ platform: "ANDROID", login: true });
    await waitFor(() => expect(s.plugin.register).toHaveBeenCalled());
    s.emit("fcm-test-1");
    await waitFor(() => expect(s.registered).toHaveLength(1));
    expect(s.registered[0]).toMatchObject({ fcmToken: "fcm-test-1", platform: "ANDROID" });
  });

  it("PC 브라우저(껍데기 아님)에서는 권한도 묻지 않는다", async () => {
    const s = await setup({ platform: null, login: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(s.plugin.checkPermissions).not.toHaveBeenCalled();
  });

  it("로그인하지 않았으면 권한을 묻지 않는다", async () => {
    const s = await setup({ platform: "ANDROID", login: false });
    await new Promise((r) => setTimeout(r, 50));
    expect(s.plugin.checkPermissions).not.toHaveBeenCalled();
  });

  it("권한을 거부하면 등록하지 않는다", async () => {
    const s = await setup({ platform: "ANDROID", login: true, receive: "denied" });
    await waitFor(() => expect(s.plugin.checkPermissions).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    expect(s.plugin.register).not.toHaveBeenCalled();
    expect(s.registered).toHaveLength(0);
  });
});
