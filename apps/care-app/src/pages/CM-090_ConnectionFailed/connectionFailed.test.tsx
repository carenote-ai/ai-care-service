import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RecipientOfflineCacheItem } from "@ai-care/contracts";
import { createOfflineListStore } from "../../offline/offlineList.js";
import { createMemorySecureStorage } from "../../offline/secureStorage.js";
import { StartScreen } from "../CM-001_Start/StartScreen.js";
import { ConnectionFailed, telHref } from "./index.js";

const kim: RecipientOfflineCacheItem = { id: "11111111-1111-4111-8111-111111111111", recipientCode: "RC-0001", name: "김순자", phone: "010-1111-2222" };
const lee: RecipientOfflineCacheItem = { id: "22222222-2222-4222-8222-222222222222", recipientCode: "RC-0002", name: "이영희", phone: null };

const state = vi.hoisted(() => ({
  status: "unreachable" as string,
  retry: undefined as unknown as ReturnType<typeof vi.fn>,
  offlineList: null as unknown,
  offlineViewLogs: null as unknown,
}));

vi.mock("../../session/SessionProvider.js", () => ({
  useServices: () => ({ offlineList: state.offlineList, offlineViewLogs: state.offlineViewLogs }),
  useSession: () => ({ status: state.status, retry: state.retry }),
}));

async function withList(items: RecipientOfflineCacheItem[]) {
  const store = createOfflineListStore({ storage: createMemorySecureStorage(), retentionDay: 7 });
  await store.replace(items);
  state.offlineList = store;
}

afterEach(cleanup);

beforeEach(() => {
  state.status = "unreachable";
  state.retry = vi.fn();
  state.offlineList = null;
  state.offlineViewLogs = null;
});

describe("CM-090 연결 실패(긴급 형태)", () => {
  it("저장 목록에서 이름·번호·전화 걸기를 보이고 조치 버튼은 막혀 있다", async () => {
    await withList([kim, lee]);
    render(<ConnectionFailed recipientId={kim.id} />);
    expect(await screen.findByText("김순자")).toBeTruthy();
    expect(screen.getByText("RC-0001")).toBeTruthy();
    expect(screen.getByRole("link", { name: "전화 걸기" }).getAttribute("href")).toBe("tel:01011112222");
    expect((screen.getByRole("button", { name: "조치하기" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("전화번호가 없으면 전화 걸기를 숨긴다", async () => {
    await withList([kim, lee]);
    render(<ConnectionFailed recipientId={lee.id} />);
    expect(await screen.findByText("이영희")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "전화 걸기" })).toBeNull();
    expect(screen.getByText("저장된 전화번호가 없습니다.")).toBeTruthy();
  });

  it("저장 목록에 없으면 이름 없이 119 안내만 보인다", async () => {
    await withList([kim]);
    render(<ConnectionFailed recipientId={lee.id} />);
    expect(await screen.findByText("응급 시 직접 119에 신고하세요.")).toBeTruthy();
    expect(screen.queryByText("김순자")).toBeNull();
    expect(screen.queryByRole("link", { name: "전화 걸기" })).toBeNull();
  });

  it("저장소가 없어도(PC 브라우저) 119 안내를 보인다", async () => {
    render(<ConnectionFailed recipientId={kim.id} />);
    expect(await screen.findByText("응급 시 직접 119에 신고하세요.")).toBeTruthy();
  });

  it("전화번호를 보이면 서버 없이 본 기록을 한 번만 남긴다", async () => {
    await withList([kim]);
    const add = vi.fn().mockResolvedValue(undefined);
    state.offlineViewLogs = { add };
    const incidentId = "55555555-5555-4555-8555-555555555555";
    const view = render(<ConnectionFailed recipientId={kim.id} incidentId={incidentId} />);
    await screen.findByText("김순자");
    view.rerender(<ConnectionFailed recipientId={kim.id} incidentId={incidentId} />);
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    expect(add).toHaveBeenCalledWith({ incidentId, recipientId: kim.id });
  });

  it("기록을 남기다 한 번 실패하면 한 번 더 시도한다", async () => {
    await withList([kim]);
    const add = vi.fn().mockRejectedValueOnce(new Error("write")).mockResolvedValueOnce(undefined);
    state.offlineViewLogs = { add };
    render(<ConnectionFailed recipientId={kim.id} incidentId="55555555-5555-4555-8555-555555555555" />);
    await waitFor(() => expect(add).toHaveBeenCalledTimes(2));
  });

  it("전화번호가 없거나 목록에 없거나 사건 ID가 없으면 기록을 남기지 않는다", async () => {
    await withList([kim, lee]);
    const add = vi.fn().mockResolvedValue(undefined);
    state.offlineViewLogs = { add };
    const incidentId = "55555555-5555-4555-8555-555555555555";
    render(<ConnectionFailed recipientId={lee.id} incidentId={incidentId} />);
    await screen.findByText("이영희");
    cleanup();
    render(<ConnectionFailed recipientId="33333333-3333-4333-8333-333333333333" incidentId={incidentId} />);
    await screen.findByText("응급 시 직접 119에 신고하세요.");
    cleanup();
    render(<ConnectionFailed recipientId={kim.id} />);
    await screen.findByText("김순자");
    expect(add).not.toHaveBeenCalled();
  });

  it("다시 시도는 세션 확인을 다시 한다", async () => {
    render(<ConnectionFailed recipientId={kim.id} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "다시 시도" })).toBeTruthy());
    screen.getByRole("button", { name: "다시 시도" }).click();
    expect(state.retry).toHaveBeenCalled();
  });

  it("전화 주소에는 숫자와 +만 남기고, 번호 꼴이 아니면 만들지 않는다", () => {
    expect(telHref("+82 10-1111-2222")).toBe("tel:+821011112222");
    expect(telHref("javascript:alert(1)")).toBeNull();
    expect(telHref("")).toBeNull();
  });
});

describe("시작 화면", () => {
  const at = (stateValue: unknown) => (
    <MemoryRouter initialEntries={[{ pathname: "/incidents/x", state: stateValue }]}>
      <StartScreen />
    </MemoryRouter>
  );

  it("서버에 닿지 못하고 알림의 대상자 번호가 있으면 CM-090을 보인다", async () => {
    await withList([kim]);
    render(at({ notificationId: "n", recipientId: kim.id }));
    expect(await screen.findByText("김순자")).toBeTruthy();
  });

  it("대상자 번호가 없으면 기존 연결 실패 안내를 보인다", () => {
    render(at({ notificationId: "n" }));
    expect(screen.getByText("서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.")).toBeTruthy();
  });

  it("확인 중이면 대상자 번호가 있어도 CM-090을 보이지 않는다", async () => {
    state.status = "checking";
    await withList([kim]);
    render(at({ notificationId: "n", recipientId: kim.id }));
    expect(screen.queryByText("김순자")).toBeNull();
  });
});
