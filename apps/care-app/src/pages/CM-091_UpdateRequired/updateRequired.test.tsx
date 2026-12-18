import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UpdateRequiredGate } from "../../version/UpdateRequiredGate.js";
import { createVersionGate } from "../../version/versionGate.js";
import { UpdateRequired } from "./index.js";

const open = vi.hoisted(() => ({ fn: vi.fn() }));
const shell = vi.hoisted(() => ({ url: vi.fn() }));
vi.mock("../../platform/externalLink.js", () => ({ openExternal: (url: string) => open.fn(url), nativeDownloadUrl: () => shell.url() }));

const block = { currentVersion: "0.1.0", requiredVersion: "0.2.0", securityBlocked: false };

afterEach(() => {
  cleanup();
  open.fn.mockReset();
});

describe("CM-091 업데이트 안내", () => {
  it("문구와 지금 버전·필요한 버전을 보인다", () => {
    render(<UpdateRequired block={block} downloadUrl="https://example.test/app.apk" />);
    expect(screen.getByRole("heading", { name: "앱을 업데이트해 주세요" })).toBeTruthy();
    expect(screen.getByText("0.1.0")).toBeTruthy();
    expect(screen.getByText("0.2.0")).toBeTruthy();
  });

  it("업데이트 버튼은 배포 주소를 브라우저로 연다", async () => {
    open.fn.mockResolvedValue(true);
    render(<UpdateRequired block={block} downloadUrl="https://example.test/app.apk" />);
    fireEvent.click(screen.getByRole("button", { name: "업데이트" }));
    expect(open.fn).toHaveBeenCalledWith("https://example.test/app.apk");
  });

  it("열지 못하면 알린다", async () => {
    open.fn.mockResolvedValue(false);
    render(<UpdateRequired block={block} downloadUrl="https://example.test/app.apk" />);
    fireEvent.click(screen.getByRole("button", { name: "업데이트" }));
    expect(await screen.findByText("브라우저를 열지 못했습니다. 잠시 뒤 다시 눌러 주세요.")).toBeTruthy();
  });

  it("빌드 값이 없으면 APK에 넣은 배포 주소를 껍데기에서 읽어 버튼을 보인다", async () => {
    shell.url.mockResolvedValue("https://example.test/shell.apk");
    open.fn.mockResolvedValue(true);
    render(<UpdateRequired block={block} downloadUrl={null} />);
    fireEvent.click(await screen.findByRole("button", { name: "업데이트" }));
    expect(open.fn).toHaveBeenCalledWith("https://example.test/shell.apk");
  });

  it("배포 주소가 어디에도 없으면 버튼 없이 안내만 보인다", async () => {
    shell.url.mockResolvedValue(null);
    render(<UpdateRequired block={block} downloadUrl={null} />);
    await waitFor(() => expect(shell.url).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "업데이트" })).toBeNull();
    expect(screen.getByText(/업데이트 주소를 찾지 못했습니다/)).toBeTruthy();
  });

  it("보안 차단이면 더 쓸 수 없다고 알린다(띠 없음)", () => {
    render(<UpdateRequired block={{ ...block, securityBlocked: true }} downloadUrl="https://example.test/app.apk" />);
    expect(screen.getByText("이 버전은 더 이상 쓸 수 없습니다.")).toBeTruthy();
    expect(screen.getByText("0.1.0")).toBeTruthy();
  });

  it("보안 차단이고 사건 중 긴급 띠가 있으면 띠와 업데이트 버튼만 보인다(이슈 127)", () => {
    render(<UpdateRequired block={{ ...block, securityBlocked: true }} downloadUrl="https://example.test/app.apk" band={<div>띠</div>} />);
    expect(screen.getByText("띠")).toBeTruthy();
    expect(screen.getByRole("button", { name: "업데이트" })).toBeTruthy();
    expect(screen.queryByText("이 버전은 더 이상 쓸 수 없습니다.")).toBeNull();
    expect(screen.queryByText("0.1.0")).toBeNull();
    expect(screen.queryByText("0.2.0")).toBeNull();
  });
});

describe("UpdateRequiredGate", () => {
  it("막히기 전엔 자식을 보이고, 서버가 앱 버전을 거절하면 앱 전체 대신 CM-091을 보인다", async () => {
    const gate = createVersionGate();
    render(
      <UpdateRequiredGate gate={gate}>
        <p>앱 화면</p>
      </UpdateRequiredGate>,
    );
    expect(screen.getByText("앱 화면")).toBeTruthy();
    act(() => gate.report({ currentVersion: "0.1.0", requiredVersion: "0.2.0", reason: null }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "앱을 업데이트해 주세요" })).toBeTruthy());
    expect(screen.queryByText("앱 화면")).toBeNull();
  });

  it("gate가 없으면 자식만 보인다", () => {
    render(
      <UpdateRequiredGate gate={null}>
        <p>앱 화면</p>
      </UpdateRequiredGate>,
    );
    expect(screen.getByText("앱 화면")).toBeTruthy();
  });
});
