// 사용자 WebSocket(명세 06장 5): 연결 뒤 첫 메시지로 AUTH, `INCIDENT_UPDATED` 수신, 끊기면 백오프 + 지터로 다시 연결.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backoffDelayMs, createWebSocketRealtime } from "./websocketClient.js";

class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(message: object) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  get messages() {
    return this.sent.map((s) => JSON.parse(s) as { type: string; payload: Record<string, unknown> });
  }
}

const ID = "20000000-0000-4000-8000-000000000001";
const updated = (overrides: object = {}) => ({
  type: "INCIDENT_UPDATED",
  ts: "2026-12-08T14:32:10+09:00",
  traceId: "t-1",
  payload: { incidentId: ID, status: "NOTIFYING_1ST", step: 1, isNew: true, updatedAt: "2026-12-08T14:32:10+09:00", ...overrides },
});

function setup(options: { token?: () => string | null; random?: () => number } = {}) {
  let tokenListener: (() => void) | null = null;
  const refresh = vi.fn(async () => true);
  const source = createWebSocketRealtime({
    url: "wss://example.test/api/v1/realtime",
    getToken: options.token ?? (() => "access-token-1"),
    onTokenChange: (l) => {
      tokenListener = l;
      return () => (tokenListener = null);
    },
    refreshToken: refresh,
    WebSocketImpl: FakeSocket as never,
    random: options.random ?? (() => 0.5),
  });
  return { source, refresh, changeToken: () => tokenListener?.() };
}

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("연결과 인증", () => {
  it("구독자가 생기기 전에는 연결하지 않고, 연결하면 첫 메시지가 AUTH(토큰은 주소가 아니라 본문)", () => {
    const { source } = setup();
    expect(FakeSocket.instances).toHaveLength(0);
    source.subscribe(() => {});
    const ws = FakeSocket.instances[0]!;
    expect(ws.url).toBe("wss://example.test/api/v1/realtime");
    expect(ws.url).not.toContain("access-token");
    ws.open();
    expect(ws.messages).toHaveLength(1);
    expect(ws.messages[0]).toMatchObject({ type: "AUTH", payload: { token: "access-token-1" } });
  });

  it("토큰이 없으면(로그인 전) 연결하지 않는다", () => {
    const { source } = setup({ token: () => null });
    source.subscribe(() => {});
    FakeSocket.instances[0]?.open();
    expect(FakeSocket.instances[0]?.sent ?? []).toHaveLength(0);
  });

  it("접근 토큰이 바뀌면 같은 연결에서 새 토큰으로 AUTH를 다시 보낸다", () => {
    let token = "t1";
    const { source, changeToken } = setup({ token: () => token });
    source.subscribe(() => {});
    const ws = FakeSocket.instances[0]!;
    ws.open();
    token = "t2";
    changeToken();
    expect(ws.messages.map((m) => m.payload.token)).toEqual(["t1", "t2"]);
  });

  it("PING에는 PONG으로 답한다", () => {
    const { source } = setup();
    source.subscribe(() => {});
    const ws = FakeSocket.instances[0]!;
    ws.open();
    ws.receive({ type: "PING", ts: "2026-12-08T14:32:10+09:00", traceId: "t", payload: {} });
    expect(ws.messages.at(-1)?.type).toBe("PONG");
  });
});

describe("LIVE_CLOSED 전달 (이슈 183)", () => {
  it("형식에 맞는 LIVE_CLOSED만 열람 종료 구독자에게 전하고, 사건 변경 구독자에게는 보내지 않는다", () => {
    const { source } = setup();
    const updates = vi.fn();
    const closed: unknown[] = [];
    source.subscribe(updates);
    const off = source.onLiveClosed((p) => closed.push(p));
    const ws = FakeSocket.instances[0]!;
    ws.open();
    ws.receive({ type: "LIVE_CLOSED", ts: "2026-12-08T14:32:10+09:00", traceId: "t", payload: { incidentId: ID, reason: "INCIDENT_CLOSED" } });
    ws.receive({ type: "LIVE_CLOSED", ts: "2026-12-08T14:32:10+09:00", traceId: "t", payload: { incidentId: ID, reason: "UNKNOWN" } });
    expect(closed).toEqual([{ incidentId: ID, reason: "INCIDENT_CLOSED" }]);
    expect(updates).not.toHaveBeenCalled();
    off();
    ws.receive({ type: "LIVE_CLOSED", ts: "2026-12-08T14:32:10+09:00", traceId: "t", payload: { incidentId: ID, reason: "TIME_OVER" } });
    expect(closed).toHaveLength(1);
  });

  it("열람 종료 구독만으로는 연결을 열지 않는다", () => {
    const { source } = setup();
    source.onLiveClosed(() => {});
    expect(FakeSocket.instances).toHaveLength(0);
  });
});

const frameMessage = (overrides: object = {}) => ({
  type: "SKELETON_FRAME",
  ts: "2026-12-08T14:32:10+09:00",
  traceId: "t-f",
  payload: { incidentId: ID, deviceId: "40000000-0000-4000-8000-000000000001", posture: "LYING", lm: null, recheckRequestId: null, seq: 1, ...overrides },
});
const authOk = { type: "AUTH_RESULT", ts: "2026-12-08T14:32:10+09:00", traceId: "t", payload: { isOk: true, reason: null } };

describe("사건 채널 구독과 실시간 좌표 (이슈 184)", () => {
  it("인증 전에 구독하면 AUTH_RESULT 뒤에 SUBSCRIBE를 보내고, 사건 변경 구독자가 없어도 연결을 연다", () => {
    const { source } = setup();
    source.subscribeLive(ID, "ticket-1");
    const ws = FakeSocket.instances[0]!;
    ws.open();
    expect(ws.messages.map((m) => m.type)).toEqual(["AUTH"]);
    ws.receive(authOk);
    expect(ws.messages.at(-1)).toMatchObject({ type: "SUBSCRIBE", payload: { incidentId: ID, wsTicket: "ticket-1" } });
    expect(source.isLiveSubscribed(ID)).toBe(true);
  });

  it("구독한 사건의 좌표만 전하고, 구독을 지우면 UNSUBSCRIBE를 보내고 더는 전하지 않는다", () => {
    const { source } = setup();
    const frames: unknown[] = [];
    source.onFrame((f) => frames.push(f));
    const off = source.subscribeLive(ID, "ticket-1");
    const ws = FakeSocket.instances[0]!;
    ws.open();
    ws.receive(authOk);
    ws.receive(frameMessage());
    ws.receive(frameMessage({ incidentId: "20000000-0000-4000-8000-000000000009" }));
    ws.receive(frameMessage({ seq: -1 }));
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ incidentId: ID, posture: "LYING", seq: 1 });
    off();
    expect(ws.messages.at(-1)).toMatchObject({ type: "UNSUBSCRIBE", payload: { incidentId: ID } });
    ws.receive(frameMessage());
    expect(frames).toHaveLength(1);
    expect(ws.readyState).toBe(3); // 구독자가 모두 빠졌으므로 연결도 닫는다
  });

  it("연결이 끊기면 구독이 사라지고, 다시 인증돼도 쓴 티켓을 다시 보내지 않는다(새 티켓으로 다시 구독해야 함)", () => {
    const { source } = setup();
    const seen: boolean[] = [];
    const authenticated = vi.fn(() => seen.push(source.isLiveSubscribed(ID)));
    source.onAuthenticated(authenticated);
    source.subscribeLive(ID, "ticket-1");
    const first = FakeSocket.instances[0]!;
    first.open();
    first.receive(authOk);
    first.close();
    expect(source.isLiveSubscribed(ID)).toBe(false);
    vi.advanceTimersByTime(2000);
    const second = FakeSocket.instances[1]!;
    second.open();
    second.receive(authOk);
    expect(second.messages.map((m) => m.type)).toEqual(["AUTH"]);
    expect(seen).toEqual([true, false]); // 처음 연결은 구독이 살아 있고, 다시 연결한 뒤에는 사라져 받는 쪽이 새 티켓을 받아야 한다
    source.subscribeLive(ID, "ticket-2");
    expect(second.messages.at(-1)).toMatchObject({ type: "SUBSCRIBE", payload: { wsTicket: "ticket-2" } });
  });

  it("LIVE_CLOSED를 받으면 그 사건 구독을 끝낸다", () => {
    const { source } = setup();
    const frames: unknown[] = [];
    source.onFrame((f) => frames.push(f));
    source.subscribeLive(ID, "ticket-1");
    const ws = FakeSocket.instances[0]!;
    ws.open();
    ws.receive(authOk);
    ws.receive({ type: "LIVE_CLOSED", ts: "2026-12-08T14:32:10+09:00", traceId: "t", payload: { incidentId: ID, reason: "TIME_OVER" } });
    ws.receive(frameMessage());
    expect(source.isLiveSubscribed(ID)).toBe(false);
    expect(frames).toHaveLength(0);
  });

  it("좌표 수신 등록만으로는 연결을 열지 않는다", () => {
    const { source } = setup();
    source.onFrame(() => {});
    expect(FakeSocket.instances).toHaveLength(0);
  });
});

describe("INCIDENT_UPDATED 전달", () => {
  it("형식에 맞는 메시지만 구독자에게 payload로 전한다", () => {
    const { source } = setup();
    const received: unknown[] = [];
    source.subscribe((p) => received.push(p));
    const ws = FakeSocket.instances[0]!;
    ws.open();
    ws.receive(updated());
    ws.receive({ type: "INCIDENT_UPDATED", ts: "x", traceId: "t", payload: { incidentId: "not-a-uuid" } });
    ws.onmessage?.({ data: "{깨진 JSON" });
    ws.receive({ type: "LIVE_CLOSED", ts: "2026-12-08T14:32:10+09:00", traceId: "t", payload: { incidentId: ID, reason: "TIME_OVER" } });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ incidentId: ID, isNew: true, status: "NOTIFYING_1ST" });
  });

  it("구독자가 여럿이어도 연결은 하나이고, 마지막 구독자가 빠지면 연결을 닫는다", () => {
    const { source } = setup();
    const a = vi.fn();
    const b = vi.fn();
    const offA = source.subscribe(a);
    const offB = source.subscribe(b);
    expect(FakeSocket.instances).toHaveLength(1);
    const ws = FakeSocket.instances[0]!;
    ws.open();
    ws.receive(updated());
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    offA();
    ws.receive(updated());
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
    offB();
    expect(ws.readyState).toBe(3);
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });
});

describe("끊김과 다시 연결", () => {
  it("끊기면 1초 → 2초 → 4초… 백오프로 다시 연결하고, 연결이 성공하면 처음 간격으로 돌아간다", () => {
    const { source } = setup({ random: () => 0.5 }); // 지터 0%
    source.subscribe(() => {});
    FakeSocket.instances[0]!.close();
    vi.advanceTimersByTime(999);
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);
    FakeSocket.instances[1]!.close();
    vi.advanceTimersByTime(1999);
    expect(FakeSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(3);
    // 인증까지 성공하면 간격을 처음으로 되돌린다
    const ws3 = FakeSocket.instances[2]!;
    ws3.open();
    ws3.receive({ type: "AUTH_RESULT", ts: "2026-12-08T14:32:10+09:00", traceId: "t", payload: { isOk: true, reason: null } });
    ws3.close();
    vi.advanceTimersByTime(1000);
    expect(FakeSocket.instances).toHaveLength(4);
  });

  it("백오프는 60초를 넘지 않고 ±30% 지터가 붙는다", () => {
    expect(backoffDelayMs(0, () => 0.5)).toBe(1000);
    expect(backoffDelayMs(3, () => 0.5)).toBe(8000);
    expect(backoffDelayMs(20, () => 0.5)).toBe(60_000);
    expect(backoffDelayMs(0, () => 0)).toBe(700);
    expect(backoffDelayMs(0, () => 1)).toBe(1300);
  });

  it("인증이 거절되면 접근 토큰을 갱신해 다시 시도한다", async () => {
    const { source, refresh } = setup();
    source.subscribe(() => {});
    const ws = FakeSocket.instances[0]!;
    ws.open();
    ws.receive({ type: "AUTH_RESULT", ts: "2026-12-08T14:32:10+09:00", traceId: "t", payload: { isOk: false, reason: "TOKEN_EXPIRED" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it("구독을 끊은 뒤에는 예약된 다시 연결도 하지 않는다", () => {
    const { source } = setup();
    const off = source.subscribe(() => {});
    FakeSocket.instances[0]!.close();
    off();
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });
});

describe("인증됨 알림 (이슈 240)", () => {
  const authResult = (isOk: boolean) => ({ type: "AUTH_RESULT", ts: "2026-12-08T14:32:10+09:00", traceId: "t", payload: { isOk, reason: isOk ? null : "TOKEN_EXPIRED" } });

  it("AUTH_RESULT(isOk 참)를 받을 때마다 알리고, 거절(isOk 거짓)이나 다른 메시지에는 알리지 않는다", () => {
    const { source } = setup();
    const authenticated = vi.fn();
    source.onAuthenticated(authenticated);
    source.subscribe(() => {});
    const ws = FakeSocket.instances[0]!;
    ws.open();
    expect(authenticated).not.toHaveBeenCalled(); // AUTH를 보냈을 뿐 결과를 받기 전
    ws.receive(authResult(true));
    expect(authenticated).toHaveBeenCalledTimes(1);
    ws.receive(updated());
    ws.receive({ type: "PING", ts: "2026-12-08T14:32:10+09:00", traceId: "t", payload: {} });
    expect(authenticated).toHaveBeenCalledTimes(1);
    // 토큰을 바꿔 다시 AUTH하면 같은 연결에서 또 인증됨
    ws.receive(authResult(true));
    expect(authenticated).toHaveBeenCalledTimes(2);
    ws.receive(authResult(false));
    expect(authenticated).toHaveBeenCalledTimes(2);
  });

  it("끊겼다 다시 이어져 인증되면 다시 알리고, 지운 알림은 부르지 않는다", () => {
    const { source } = setup();
    const kept = vi.fn();
    const removed = vi.fn();
    source.onAuthenticated(kept);
    const off = source.onAuthenticated(removed);
    source.subscribe(() => {});
    const first = FakeSocket.instances[0]!;
    first.open();
    first.receive(authResult(true));
    first.close();
    vi.advanceTimersByTime(1000);
    const second = FakeSocket.instances[1]!;
    second.open();
    off();
    second.receive(authResult(true));
    expect(kept).toHaveBeenCalledTimes(2);
    expect(removed).toHaveBeenCalledTimes(1);
  });
});
