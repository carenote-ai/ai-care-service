// 관리자 웹이 https가 아닌 주소(로컬 개발의 `http://localhost`)로 떠 있을 때의 `AD-043`(이슈 #94, 검토 지적 F-4).
// 이 파일은 시험 환경의 기본 주소(http)로 돕니다. https 주소의 흐름은 `AD-050_DeviceList/devices.screens.test.tsx`에 있습니다.
import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../App";
import { createServices } from "../../services";
import { SessionProvider } from "../../session/SessionProvider";
import { FakeServer } from "../../testing/fakeServer";
import { installDeviceFakes } from "../../testing/fake/devices";
import { installRecipientFakes, RECIPIENT_ID } from "../../testing/fake/recipients";

afterEach(cleanup);

describe("AD-043 기기 등록 QR — https가 아닌 주소", () => {
  it("QR을 만들지 않고 안내만 보이며, 등록 코드를 발급하지 않는다", async () => {
    expect(window.location.protocol).toBe("http:");
    const server = new FakeServer();
    server.signInFromOtherApp("TEST-A01");
    installRecipientFakes(server);
    installDeviceFakes(server);
    render(
      <MemoryRouter initialEntries={[`/recipients/${RECIPIENT_ID}/devices/new`]}>
        <SessionProvider services={createServices(server.fetch, "/api/v1")}>
          <App />
        </SessionProvider>
      </MemoryRouter>,
    );
    const dialog = await screen.findByRole("dialog", { name: "기기 등록 QR" });
    expect(within(dialog).getByText("이 주소에서는 등록 QR을 만들 수 없습니다")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "QR 만들기" })).toBeNull();
    expect(within(dialog).queryByRole("img", { name: "기기 등록 QR" })).toBeNull();
    expect(server.requests.some((r) => r.method === "POST" && r.path.endsWith("/device-registration-codes"))).toBe(false);
  });
});
