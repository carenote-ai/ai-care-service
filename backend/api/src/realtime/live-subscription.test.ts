import { randomUUID } from "node:crypto";
import type { Role } from "@ai-care/contracts";
import { createLogger, loadConfig } from "@ai-care/shared";
import { createMemoryRedisHub, publishLiveClosed } from "@ai-care/shared/realtime";
import { beforeEach, describe, expect, it } from "vitest";
import { createLiveTicketStore, type LiveTicketStore } from "../live/ws-ticket.js";
import { createRealtimeGateway, type WsSocket } from "./gateway.js";
import { isAllowedOrigin } from "./routes.js";
import { createFakeScheduler, type FakeScheduler } from "./scheduler.js";

// 실시간 열람 구독(#182): 1회용 `wsTicket`, 열람 시간이 끝난 뒤의 구독 거부, `LIVE_CLOSED`, 본 시간 기록, 접속 Origin 검사를 가짜 소켓·가짜 시계로 확인합니다.

const config = loadConfig();
const TICKET_TTL_SEC = config.live.ws_ticket_ttl_sec;
const logger = createLogger({ service: "test", write: () => undefined });

class FakeSocket implements WsSocket {
  readonly sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
  closed: { code?: number; reason?: string } | null = null;
  readyState = 1;
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
    this.readyState = 3;
  }
  ofType = (type: string) => this.sent.filter((m) => m.type === type);
}

const msg = (type: string, payload: object, scheduler: FakeScheduler) => JSON.stringify({ type, ts: new Date(scheduler.now()).toISOString(), traceId: randomUUID(), payload });
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const PING_MS = config.realtime.ws_ping_interval_sec * 1000;

/** 시계를 `ms`만큼 보내되 서버 PING마다 PONG을 보내 연결이 살아 있게 합니다. */
async function advanceAlive(scheduler: FakeScheduler, conns: Array<{ receive(raw: string): Promise<void> }>, ms: number) {
  let left = ms;
  while (left > 0) {
    const step = Math.min(left, PING_MS - 1);
    scheduler.advance(step);
    left -= step;
    for (const conn of conns) await conn.receive(msg("PONG", {}, scheduler));
  }
}

describe("실시간 열람 구독 (#182)", () => {
  let scheduler: FakeScheduler;
  let hub: ReturnType<typeof createMemoryRedisHub>;
  let tickets: LiveTicketStore;
  let openIncidents: Set<string>;
  let ended: Array<{ userId: string; incidentId: string; startedAt: Date; endedAt: Date }>;
  const userId = randomUUID();
  const otherUserId = randomUUID();
  const incidentId = randomUUID();

  function makeGateway(live: { isLiveOpen?: (incidentId: string) => Promise<boolean> } = {}) {
    return createRealtimeGateway({
      config,
      scheduler,
      redis: hub.client(),
      logger,
      verifyUserToken: (token) => {
        const [kind, id, role] = token.split(":");
        return kind === "user" ? { userId: id!, role: role as Role, expiresAt: new Date(scheduler.now() + 15 * 60_000) } : null;
      },
      verifyDeviceToken: () => null,
      findDevice: async () => null,
      canViewRecipient: async () => true,
      currentCommands: async () => [],
      handleFrame: async () => ({ kind: "ACCEPTED", isRecheck: false }),
      live: {
        consumeTicket: (ticket) => tickets.consume(ticket),
        isLiveOpen: live.isLiveOpen ?? (async (id) => openIncidents.has(id)),
        onViewEnded: async (input) => void ended.push(input),
      },
    });
  }

  async function connectUser(gateway: ReturnType<typeof makeGateway>, id = userId) {
    const socket = new FakeSocket();
    const conn = gateway.connect(socket);
    await conn.receive(msg("AUTH", { token: `user:${id}:CARE_WORKER` }, scheduler));
    return { socket, conn };
  }

  beforeEach(() => {
    scheduler = createFakeScheduler();
    hub = createMemoryRedisHub({ now: () => scheduler.now() });
    tickets = createLiveTicketStore(hub.client());
    openIncidents = new Set([incidentId]);
    ended = [];
  });

  it("발급받은 티켓으로 구독하고, LIVE_CLOSED를 받으면 구독이 끝나며 본 시간이 기록된다", async () => {
    const gateway = makeGateway();
    await gateway.start();
    const { socket, conn } = await connectUser(gateway);
    const ticket = await tickets.issue({ userId, incidentId }, TICKET_TTL_SEC);
    await conn.receive(msg("SUBSCRIBE", { incidentId, wsTicket: ticket }, scheduler));
    expect(socket.ofType("LIVE_CLOSED")).toHaveLength(0);

    await advanceAlive(scheduler, [conn], 90_000);
    await publishLiveClosed(hub.client(), { incidentId, reason: "TIME_OVER", traceId: randomUUID() });
    await settle();
    expect(socket.ofType("LIVE_CLOSED")).toEqual([expect.objectContaining({ payload: { incidentId, reason: "TIME_OVER" } })]);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.endedAt.getTime() - ended[0]!.startedAt.getTime()).toBe(90_000);
    // 구독이 끝났으므로 같은 사건의 두 번째 알림은 받지 않는다. 연결(사건 갱신용)은 열려 있다.
    await publishLiveClosed(hub.client(), { incidentId, reason: "INCIDENT_CLOSED", traceId: randomUUID() });
    await settle();
    expect(socket.ofType("LIVE_CLOSED")).toHaveLength(1);
    expect(socket.closed).toBeNull();
    await gateway.stop();
  });

  describe("실시간 좌표 전달 (F-LIVE-02, #184)", () => {
    const deviceId = randomUUID();
    const frame = (extra: Record<string, unknown> = {}) => ({ incidentId, deviceId, posture: "LYING", lm: null, recheckRequestId: randomUUID(), seq: 7, ...extra });

    async function connectDevice(gateway: ReturnType<typeof makeGateway>, outcome: "ACCEPTED" | "IGNORED" = "ACCEPTED") {
      const socket = new FakeSocket();
      const conn = gateway.connect(socket);
      await conn.receive(msg("AUTH", { token: `device:${deviceId}` }, scheduler));
      return { socket, conn, outcome };
    }

    function makeFrameGateway(outcome: { kind: string }, deviceOk = true) {
      return createRealtimeGateway({
        config,
        scheduler,
        redis: hub.client(),
        logger,
        verifyUserToken: (token) => {
          const [kind, id, role] = token.split(":");
          return kind === "user" ? { userId: id!, role: role as Role, expiresAt: new Date(scheduler.now() + 15 * 60_000) } : null;
        },
        verifyDeviceToken: (token) => (deviceOk && token.startsWith("device:") ? { deviceId, tokenId: "t" } : null),
        findDevice: async () => ({ id: deviceId, recipientId: randomUUID(), tokenId: "t", isActive: true }),
        canViewRecipient: async () => true,
        currentCommands: async () => [],
        handleFrame: async () => outcome as never,
        live: { consumeTicket: (ticket) => tickets.consume(ticket), isLiveOpen: async (id) => openIncidents.has(id), onViewEnded: async () => undefined },
      });
    }

    it("받아들인 좌표를 그 사건을 구독한 연결에만 보내고, 다른 서버에 붙은 화면에도 간다", async () => {
      const gatewayA = makeFrameGateway({ kind: "ACCEPTED" });
      const gatewayB = makeFrameGateway({ kind: "ACCEPTED" });
      await gatewayA.start();
      await gatewayB.start();
      const device = await connectDevice(gatewayA);
      const viewer = await connectUser(gatewayB);
      const bystander = await connectUser(gatewayB, otherUserId);
      await viewer.conn.receive(msg("SUBSCRIBE", { incidentId, wsTicket: await tickets.issue({ userId, incidentId }, TICKET_TTL_SEC) }, scheduler));

      await device.conn.receive(msg("SKELETON_FRAME", frame({ nickname: "덧붙인 값" }), scheduler));
      await settle();
      expect(viewer.socket.ofType("SKELETON_FRAME")).toEqual([
        expect.objectContaining({ payload: { incidentId, deviceId, posture: "LYING", lm: null, recheckRequestId: null, seq: 7 } }),
      ]);
      expect(bystander.socket.ofType("SKELETON_FRAME")).toHaveLength(0);
      await gatewayA.stop();
      await gatewayB.stop();
    });

    it("받아들이지 않은 좌표와 구독을 끊은 뒤의 좌표는 보내지 않는다", async () => {
      const rejecting = makeFrameGateway({ kind: "IGNORED" });
      await rejecting.start();
      const device = await connectDevice(rejecting);
      const viewer = await connectUser(rejecting);
      await viewer.conn.receive(msg("SUBSCRIBE", { incidentId, wsTicket: await tickets.issue({ userId, incidentId }, TICKET_TTL_SEC) }, scheduler));
      await device.conn.receive(msg("SKELETON_FRAME", frame(), scheduler));
      await settle();
      expect(viewer.socket.ofType("SKELETON_FRAME")).toHaveLength(0);
      await rejecting.stop();

      const accepting = makeFrameGateway({ kind: "ACCEPTED" });
      await accepting.start();
      const device2 = await connectDevice(accepting);
      const viewer2 = await connectUser(accepting);
      await viewer2.conn.receive(msg("SUBSCRIBE", { incidentId, wsTicket: await tickets.issue({ userId, incidentId }, TICKET_TTL_SEC) }, scheduler));
      await viewer2.conn.receive(msg("UNSUBSCRIBE", { incidentId, wsTicket: "-" }, scheduler));
      await device2.conn.receive(msg("SKELETON_FRAME", frame(), scheduler));
      await settle();
      expect(viewer2.socket.ofType("SKELETON_FRAME")).toHaveLength(0);
      await accepting.stop();
    });
  });

  it("이미 쓴 티켓으로는 다시 구독할 수 없다", async () => {
    const gateway = makeGateway();
    const ticket = await tickets.issue({ userId, incidentId }, TICKET_TTL_SEC);
    const first = await connectUser(gateway);
    await first.conn.receive(msg("SUBSCRIBE", { incidentId, wsTicket: ticket }, scheduler));
    expect(first.socket.ofType("LIVE_CLOSED")).toHaveLength(0);

    const second = await connectUser(gateway);
    await second.conn.receive(msg("SUBSCRIBE", { incidentId, wsTicket: ticket }, scheduler));
    expect(second.socket.ofType("LIVE_CLOSED")).toHaveLength(1);
  });

  it(`티켓은 ${TICKET_TTL_SEC}초가 지나면 쓸 수 없다`, async () => {
    const gateway = makeGateway();
    const { socket, conn } = await connectUser(gateway);
    const ticket = await tickets.issue({ userId, incidentId }, TICKET_TTL_SEC);
    await advanceAlive(scheduler, [conn], TICKET_TTL_SEC * 1000);
    await conn.receive(msg("SUBSCRIBE", { incidentId, wsTicket: ticket }, scheduler));
    expect(socket.ofType("LIVE_CLOSED")).toHaveLength(1);
  });

  it("열람 시간이 끝난 뒤 받은 티켓으로는 구독할 수 없다", async () => {
    const gateway = makeGateway();
    const { socket, conn } = await connectUser(gateway);
    const ticket = await tickets.issue({ userId, incidentId }, TICKET_TTL_SEC);
    openIncidents.clear();
    await conn.receive(msg("SUBSCRIBE", { incidentId, wsTicket: ticket }, scheduler));
    expect(socket.ofType("LIVE_CLOSED")).toHaveLength(1);
    expect(ended).toHaveLength(0);
  });

  it("열려 있는지 확인하는 동안 LIVE_CLOSED가 오면 구독이 남지 않는다", async () => {
    let release: (isOpen: boolean) => void = () => undefined;
    const gateway = makeGateway({ isLiveOpen: () => new Promise<boolean>((resolve) => (release = resolve)) });
    await gateway.start();
    const { socket, conn } = await connectUser(gateway);
    const subscribing = conn.receive(msg("SUBSCRIBE", { incidentId, wsTicket: await tickets.issue({ userId, incidentId }, TICKET_TTL_SEC) }, scheduler));
    await settle();
    await publishLiveClosed(hub.client(), { incidentId, reason: "TIME_OVER", traceId: randomUUID() });
    await settle();
    release(true); // 닫히기 전에 읽은 "열림"이 늦게 돌아온 경우
    await subscribing;
    expect(socket.ofType("LIVE_CLOSED")).toHaveLength(1);

    await publishLiveClosed(hub.client(), { incidentId, reason: "INCIDENT_CLOSED", traceId: randomUUID() });
    await settle();
    expect(socket.ofType("LIVE_CLOSED")).toHaveLength(1);
    await gateway.stop();
  });

  it("다른 사람에게 발급된 티켓이나 다른 사건의 티켓으로는 구독할 수 없다", async () => {
    const gateway = makeGateway();
    const { socket, conn } = await connectUser(gateway, otherUserId);
    await conn.receive(msg("SUBSCRIBE", { incidentId, wsTicket: await tickets.issue({ userId, incidentId }, TICKET_TTL_SEC) }, scheduler));
    const otherIncident = randomUUID();
    openIncidents.add(otherIncident);
    await conn.receive(msg("SUBSCRIBE", { incidentId, wsTicket: await tickets.issue({ userId: otherUserId, incidentId: otherIncident }, TICKET_TTL_SEC) }, scheduler));
    expect(socket.ofType("LIVE_CLOSED")).toHaveLength(2);
  });

  it("구독 해제와 연결 끊김도 본 시간을 기록한다", async () => {
    const gateway = makeGateway();
    const a = await connectUser(gateway);
    await a.conn.receive(msg("SUBSCRIBE", { incidentId, wsTicket: await tickets.issue({ userId, incidentId }, TICKET_TTL_SEC) }, scheduler));
    await advanceAlive(scheduler, [a.conn], 30_000);
    await a.conn.receive(msg("UNSUBSCRIBE", { incidentId, wsTicket: "-" }, scheduler));
    const b = await connectUser(gateway);
    await b.conn.receive(msg("SUBSCRIBE", { incidentId, wsTicket: await tickets.issue({ userId, incidentId }, TICKET_TTL_SEC) }, scheduler));
    await advanceAlive(scheduler, [b.conn], 45_000);
    b.conn.closed();
    await settle();
    expect(ended.map((e) => e.endedAt.getTime() - e.startedAt.getTime())).toEqual([30_000, 45_000]);
  });
});

describe("접속 Origin 검사 (F-LIVE-01, 보안 SR-14·15)", () => {
  const allowed = ["https://carenote-ai.cloud", "http://localhost:5173"];

  it("허용 목록의 Origin만 받는다", () => {
    expect(isAllowedOrigin("https://carenote-ai.cloud", allowed)).toBe(true);
    expect(isAllowedOrigin("https://carenote-ai.cloud/", allowed)).toBe(true);
    expect(isAllowedOrigin("https://evil.example", allowed)).toBe(false);
    expect(isAllowedOrigin("http://carenote-ai.cloud", allowed)).toBe(false);
  });

  it("Origin이 없는 네이티브 연결(감지 앱)은 토큰으로만 본다", () => {
    expect(isAllowedOrigin(undefined, allowed)).toBe(true);
  });

  it("허용 목록이 비어 있으면 Origin이 있는 연결은 모두 거절한다", () => {
    expect(isAllowedOrigin("https://carenote-ai.cloud", [])).toBe(false);
  });
});
