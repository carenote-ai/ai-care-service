import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FcmNotificationData, RecipientOfflineCacheItem } from "@ai-care/contracts";
import { OfflineListSync } from "./OfflineListSync.js";
import { createOfflineListStore } from "./offlineList.js";
import { createMemorySecureStorage } from "./secureStorage.js";

const kim: RecipientOfflineCacheItem = { id: "11111111-1111-4111-8111-111111111111", recipientCode: "RC-0001", name: "김순자", phone: "010-1111-2222" };

const state = vi.hoisted(() => ({
  status: "authenticated" as string,
  role: "CARE_WORKER" as string,
  listOfflineCache: undefined as unknown as ReturnType<typeof vi.fn>,
  recordOfflineViewLog: undefined as unknown as ReturnType<typeof vi.fn>,
  listener: null as null | ((data: FcmNotificationData) => void),
}));

vi.mock("../session/SessionProvider.js", () => ({
  useServices: () => ({
    api: { listOfflineCache: state.listOfflineCache, recordOfflineViewLog: state.recordOfflineViewLog },
    push: {
      subscribe: (listener: (data: FcmNotificationData) => void) => {
        state.listener = listener;
        return () => {
          state.listener = null;
        };
      },
    },
  }),
  useSession: () => ({ status: state.status, me: state.status === "authenticated" ? { role: state.role } : null }),
}));

function setup(stored?: RecipientOfflineCacheItem[]) {
  const store = createOfflineListStore({ storage: createMemorySecureStorage(), retentionDay: 7 });
  return { store, ready: stored ? store.replace(stored) : Promise.resolve() };
}

beforeEach(() => {
  state.status = "authenticated";
  state.role = "CARE_WORKER";
  state.listOfflineCache = vi.fn().mockResolvedValue([kim]);
  state.recordOfflineViewLog = vi.fn().mockResolvedValue({ eventId: "e", isDuplicate: false });
  state.listener = null;
});

describe("OfflineListSync", () => {
  it("담당자가 로그인하면 서버에서 받아 저장한다", async () => {
    const { store } = setup();
    render(<OfflineListSync store={store} />);
    await waitFor(async () => expect(await store.load()).toEqual([kim]));
  });

  it("배정 변경 알림을 받으면 다시 받는다", async () => {
    const { store } = setup();
    render(<OfflineListSync store={store} />);
    await waitFor(() => expect(state.listOfflineCache).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(state.listener).not.toBeNull());
    state.listener?.({ notificationId: "n", type: "ASSIGNMENT_CHANGED", channel: "GENERAL" } as FcmNotificationData);
    await waitFor(() => expect(state.listOfflineCache).toHaveBeenCalledTimes(2));
  });

  it("다른 종류의 알림에는 다시 받지 않는다", async () => {
    const { store } = setup();
    render(<OfflineListSync store={store} />);
    await waitFor(() => expect(state.listener).not.toBeNull());
    await waitFor(() => expect(state.listOfflineCache).toHaveBeenCalledTimes(1));
    state.listener?.({ notificationId: "n", type: "REPORT_DELIVERED", channel: "GENERAL" } as FcmNotificationData);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.listOfflineCache).toHaveBeenCalledTimes(1);
  });

  it("로그아웃(anonymous)이면 지운다", async () => {
    const { store, ready } = setup([kim]);
    await ready;
    state.status = "anonymous";
    render(<OfflineListSync store={store} />);
    await waitFor(async () => expect(await store.load()).toBeNull());
  });

  it("보호자 같은 다른 역할로 로그인하면 앞 사람의 목록을 지우고 받지 않는다", async () => {
    const { store, ready } = setup([kim]);
    await ready;
    state.role = "GUARDIAN";
    render(<OfflineListSync store={store} />);
    await waitFor(async () => expect(await store.load()).toBeNull());
    expect(state.listOfflineCache).not.toHaveBeenCalled();
  });

  it("서버에 닿지 못하면 있던 목록을 그대로 둔다", async () => {
    const { store, ready } = setup([kim]);
    await ready;
    state.listOfflineCache = vi.fn().mockRejectedValue(new Error("offline"));
    render(<OfflineListSync store={store} />);
    await waitFor(() => expect(state.listOfflineCache).toHaveBeenCalled());
    expect(await store.load()).toEqual([kim]);
  });

  it("저장소가 없으면(PC 브라우저) 아무것도 부르지 않는다", () => {
    render(<OfflineListSync store={null} />);
    expect(state.listOfflineCache).not.toHaveBeenCalled();
  });
});

describe("OfflineListSync 경합", () => {
  it("받는 중에 로그아웃하면 늦게 온 응답이 지운 목록을 다시 쓰지 못한다", async () => {
    const { store } = setup();
    let finish: (items: RecipientOfflineCacheItem[]) => void = () => undefined;
    state.listOfflineCache = vi.fn().mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const view = render(<OfflineListSync store={store} />);
    await waitFor(() => expect(state.listOfflineCache).toHaveBeenCalled());
    state.status = "anonymous";
    view.rerender(<OfflineListSync store={store} />);
    finish([kim]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await store.load()).toBeNull();
  });
});

describe("OfflineListSync 서버 없이 본 기록", () => {
  const body = { eventId: "00000000-0000-4000-8000-000000000001", incidentId: "55555555-5555-4555-8555-555555555555", recipientId: kim.id, viewedAt: "2026-12-17T03:00:00.000Z" };

  it("담당자가 로그인하면 남은 기록을 올린다", async () => {
    const { store } = setup();
    const flush = vi.fn(async (send: (b: typeof body) => Promise<unknown>) => void (await send(body)));
    render(<OfflineListSync store={store} logs={{ add: vi.fn(), count: vi.fn(), flush } as never} />);
    await waitFor(() => expect(state.recordOfflineViewLog).toHaveBeenCalledWith(body));
  });

  it("담당자가 아니거나 로그아웃 상태면 올리지 않는다", async () => {
    const { store } = setup();
    const flush = vi.fn();
    state.role = "GUARDIAN";
    const view = render(<OfflineListSync store={store} logs={{ add: vi.fn(), count: vi.fn(), flush } as never} />);
    state.status = "anonymous";
    view.rerender(<OfflineListSync store={store} logs={{ add: vi.fn(), count: vi.fn(), flush } as never} />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(flush).not.toHaveBeenCalled();
  });
});
