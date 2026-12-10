import { randomUUID } from "node:crypto";
import type { Role } from "@ai-care/contracts";
import { createLogger, loadConfig } from "@ai-care/shared";
import { createIncidentUpdatedNotifier, createMemoryRedisHub, devicePresenceKey, isDeviceConnected, REALTIME_CHANNEL } from "@ai-care/shared/realtime";
import { beforeEach, describe, expect, it } from "vitest";
import { AUTH_TIMEOUT_SEC, CLOSE, createRealtimeGateway, REAUTH_GRACE_SEC, type GatewayDeps, type WsSocket } from "./gateway.js";
import { createFakeScheduler, type FakeScheduler } from "./scheduler.js";

// 사용자·기기 WebSocket 연결의 시간 규칙과 권한을 가짜 소켓·가짜 시계로 확인합니다(#101 완료 조건 4·6).
// 시간·횟수는 설정 파일의 값으로 계산합니다.

const config = loadConfig();
const PING_MS = config.realtime.ws_ping_interval_sec * 1000;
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
  types = () => this.sent.map((m) => m.type);
}

const userToken = (userId: string, role: Role, expiresAtMs: number) => `user:${userId}:${role}:${expiresAtMs}`;
const deviceToken = (deviceId: string) => `device:${deviceId}`;
const msg = (type: string, payload: object = {}, scheduler?: FakeScheduler) =>
  JSON.stringify({ type, ts: new Date(scheduler?.now() ?? Date.now()).toISOString(), traceId: randomUUID(), payload });

describe("WebSocket 게이트웨이", () => {
  let scheduler: FakeScheduler;
  let hub: ReturnType<typeof createMemoryRedisHub>;
  let allowed: Map<string, boolean>; // `${userId}:${recipientId}` → 볼 수 있는지
  let commands: Array<{ type: "INCIDENT_MODE_START" | "RECHECK_REQUEST"; payload: Record<string, unknown> }>;
  let frames: unknown[];
  let revoked: Set<string>;
  const recipientId = randomUUID();
  const deviceId = randomUUID();

  function makeGateway(overrides: Partial<GatewayDeps> = {}) {
    return createRealtimeGateway({
      config,
      scheduler,
      redis: hub.client(),
      logger,
      verifyUserToken: (token) => {
        const [kind, userId, role, exp] = token.split(":");
        return kind === "user" ? { userId: userId!, role: role as Role, expiresAt: new Date(Number(exp)) } : null;
      },
      verifyDeviceToken: (token) => (token.startsWith("device:") ? { deviceId: token.slice(7), tokenId: "tok" } : null),
      findDevice: async (id) => ({ id, recipientId, tokenId: "tok", isActive: !revoked.has(id) }),
      canViewRecipient: async (user, rid) => allowed.get(`${user.userId}:${rid}`) ?? false,
      currentCommands: async () => commands,
      handleFrame: async (_device, message) => {
        frames.push(message.payload);
        return { kind: "ACCEPTED", isRecheck: false };
      },
      ...overrides,
    });
  }
  /** 시계를 `ms`만큼 보내되 서버 PING마다 PONG을 보내 연결이 살아 있게 합니다. */
  async function advanceAlive(conn: { receive(raw: string): Promise<void> }, ms: number) {
    let left = ms;
    while (left > 0) {
      const step = Math.min(left, PING_MS - 1);
      scheduler.advance(step);
      left -= step;
      await conn.receive(msg("PONG"));
    }
  }
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    scheduler = createFakeScheduler();
    hub = createMemoryRedisHub({ now: () => scheduler.now() });
    allowed = new Map();
    commands = [];
    frames = [];
    revoked = new Set();
  });

  describe("첫 메시지 AUTH (5초)", () => {
    it("5초 안에 AUTH가 없으면 연결을 끊는다", async () => {
      const gateway = makeGateway();
      const socket = new FakeSocket();
      gateway.connect(socket);
      scheduler.advance(AUTH_TIMEOUT_SEC * 1000 - 1);
      expect(socket.closed).toBeNull();
      scheduler.advance(1);
      expect(socket.closed).toEqual({ code: CLOSE.AUTH_FAILED, reason: "AUTH_TIMEOUT" });
      expect(gateway.stats().connections).toBe(0);
    });

    it("5초 안에 AUTH가 오면 끊기지 않는다", async () => {
      const gateway = makeGateway();
      const socket = new FakeSocket();
      const conn = gateway.connect(socket);
      scheduler.advance(AUTH_TIMEOUT_SEC * 1000 - 1);
      await conn.receive(msg("AUTH", { token: userToken("u1", "CARE_WORKER", scheduler.now() + 15 * 60_000) }, scheduler));
      scheduler.advance(AUTH_TIMEOUT_SEC * 1000);
      expect(socket.closed).toBeNull();
      expect(socket.sent[0]).toMatchObject({ type: "AUTH_RESULT", payload: { isOk: true, reason: null } });
    });

    it("AUTH가 아닌 첫 메시지는 거부하고 끊는다", async () => {
      const socket = new FakeSocket();
      await makeGateway().connect(socket).receive(msg("PONG"));
      expect(socket.closed?.code).toBe(CLOSE.AUTH_FAILED);
      expect(socket.sent).toHaveLength(0);
    });

    it("읽을 수 없는 첫 메시지는 끊는다", async () => {
      const socket = new FakeSocket();
      await makeGateway().connect(socket).receive("not json");
      expect(socket.closed?.code).toBe(CLOSE.BAD_REQUEST);
    });

    it("틀린 토큰은 실패 결과를 보내고 끊는다. 이유에 토큰 값을 싣지 않는다", async () => {
      const socket = new FakeSocket();
      await makeGateway().connect(socket).receive(msg("AUTH", { token: "garbage-token-value" }));
      expect(socket.sent[0]).toMatchObject({ type: "AUTH_RESULT", payload: { isOk: false, reason: "AUTH_TOKEN_INVALID" } });
      expect(JSON.stringify(socket.sent)).not.toContain("garbage-token-value");
      expect(socket.closed?.code).toBe(CLOSE.AUTH_FAILED);
    });

    it("이미 만료된 토큰과 대상자 역할은 거부한다", async () => {
      const expired = new FakeSocket();
      await makeGateway().connect(expired).receive(msg("AUTH", { token: userToken("u1", "CARE_WORKER", scheduler.now() - 1) }));
      expect(expired.sent[0]?.payload).toMatchObject({ isOk: false, reason: "AUTH_TOKEN_EXPIRED" });
      const recipient = new FakeSocket();
      await makeGateway().connect(recipient).receive(msg("AUTH", { token: userToken("u1", "RECIPIENT", scheduler.now() + 60_000) }));
      expect(recipient.sent[0]?.payload).toMatchObject({ isOk: false, reason: "AUTH_ROLE_FORBIDDEN" });
    });
  });

  describe("접근 토큰 만료와 다시 AUTH", () => {
    it("만료 뒤 60초 안에 다시 AUTH하지 않으면 끊는다 (60초 전에는 끊지 않는다)", async () => {
      const gateway = makeGateway();
      const socket = new FakeSocket();
      const conn = gateway.connect(socket);
      const expiresAt = scheduler.now() + 15 * 60_000;
      await conn.receive(msg("AUTH", { token: userToken("u1", "CARE_WORKER", expiresAt) }));
      await advanceAlive(conn, expiresAt - scheduler.now() + REAUTH_GRACE_SEC * 1000 - 1);
      expect(socket.closed).toBeNull();
      scheduler.advance(1);
      expect(socket.closed).toEqual({ code: CLOSE.AUTH_FAILED, reason: "AUTH_EXPIRED" });
    });

    it("새 토큰으로 다시 AUTH하면 새 만료 시각을 기준으로 이어 간다", async () => {
      const gateway = makeGateway();
      const socket = new FakeSocket();
      const conn = gateway.connect(socket);
      const first = scheduler.now() + 15 * 60_000;
      await conn.receive(msg("AUTH", { token: userToken("u1", "CARE_WORKER", first) }));
      await advanceAlive(conn, first - scheduler.now() - 60_000); // 만료 1분 전에 갱신
      const second = scheduler.now() + 15 * 60_000;
      await conn.receive(msg("AUTH", { token: userToken("u1", "CARE_WORKER", second) }));
      expect(socket.sent.filter((m) => m.type === "AUTH_RESULT").map((m) => m.payload.isOk)).toEqual([true, true]);

      await advanceAlive(conn, first - scheduler.now() + REAUTH_GRACE_SEC * 1000 + 1); // 첫 토큰 기준 시각이 지나도
      expect(socket.closed).toBeNull();
      await advanceAlive(conn, second - scheduler.now() + REAUTH_GRACE_SEC * 1000 - 1);
      expect(socket.closed).toBeNull();
      scheduler.advance(1);
      expect(socket.closed?.reason).toBe("AUTH_EXPIRED");
    });

    it("다시 보낸 AUTH가 다른 사용자의 토큰이면 거부하고 끊는다", async () => {
      const socket = new FakeSocket();
      const conn = makeGateway().connect(socket);
      await conn.receive(msg("AUTH", { token: userToken("u1", "CARE_WORKER", scheduler.now() + 60_000) }));
      await conn.receive(msg("AUTH", { token: userToken("u2", "ADMIN", scheduler.now() + 60_000) }));
      expect(socket.sent[1]?.payload).toMatchObject({ isOk: false });
      expect(socket.closed).not.toBeNull();
    });

    it("다시 보낸 AUTH가 실패해도 아직 유효한 연결은 끊지 않는다(앱이 토큰을 갱신하고 닫는다)", async () => {
      const socket = new FakeSocket();
      const conn = makeGateway().connect(socket);
      await conn.receive(msg("AUTH", { token: userToken("u1", "CARE_WORKER", scheduler.now() + 60_000) }));
      await conn.receive(msg("AUTH", { token: "bad" }));
      expect(socket.sent[1]?.payload).toMatchObject({ isOk: false, reason: "AUTH_TOKEN_INVALID" });
      expect(socket.closed).toBeNull();
    });
  });

  describe("서버 PING", () => {
    it("realtime.ws_ping_interval_sec마다 PING을 보내고, 답이 없으면 다음 주기에 끊는다", async () => {
      const socket = new FakeSocket();
      await makeGateway().connect(socket).receive(msg("AUTH", { token: userToken("u1", "CARE_WORKER", scheduler.now() + 3_600_000) }));
      scheduler.advance(PING_MS - 1);
      expect(socket.types()).toEqual(["AUTH_RESULT"]);
      scheduler.advance(1);
      expect(socket.types()).toEqual(["AUTH_RESULT", "PING"]);
      scheduler.advance(PING_MS);
      expect(socket.closed).toEqual({ code: CLOSE.PING_TIMEOUT, reason: "PING_TIMEOUT" });
    });

    it("PONG을 보내면 연결이 이어진다", async () => {
      const socket = new FakeSocket();
      const conn = makeGateway().connect(socket);
      await conn.receive(msg("AUTH", { token: userToken("u1", "CARE_WORKER", scheduler.now() + 3_600_000) }));
      for (let i = 0; i < 4; i += 1) {
        scheduler.advance(PING_MS);
        await conn.receive(msg("PONG"));
      }
      expect(socket.closed).toBeNull();
      expect(socket.types().filter((t) => t === "PING")).toHaveLength(4);
    });
  });

  describe("INCIDENT_UPDATED는 그 사건을 볼 권한이 있는 연결에만 간다", () => {
    const incidentId = randomUUID();
    const publish = async (hubClient = hub.client()) => {
      const notify = createIncidentUpdatedNotifier({ redis: hubClient, logger });
      await notify({ incidentId, recipientId, status: "NOTIFYING_1ST", step: 1, isNew: true, updatedAt: new Date(), traceId: "trace-1" });
      await settle();
    };

    it("권한 있는 담당자·보호자에게만 가고, 권한 없는 연결과 인증 전 연결에는 가지 않는다", async () => {
      const gateway = makeGateway();
      await gateway.start();
      allowed.set(`worker:${recipientId}`, true);
      allowed.set(`guardian:${recipientId}`, true);
      const open = async (userId: string, role: Role) => {
        const socket = new FakeSocket();
        await gateway.connect(socket).receive(msg("AUTH", { token: userToken(userId, role, scheduler.now() + 3_600_000) }));
        return socket;
      };
      const worker = await open("worker", "CARE_WORKER");
      const guardian = await open("guardian", "GUARDIAN");
      const stranger = await open("stranger", "CARE_WORKER");
      const unauthenticated = new FakeSocket();
      gateway.connect(unauthenticated);

      await publish();
      for (const socket of [worker, guardian]) {
        expect(socket.sent.at(-1)).toMatchObject({
          type: "INCIDENT_UPDATED",
          traceId: "trace-1",
          payload: { incidentId, status: "NOTIFYING_1ST", step: 1, isNew: true },
        });
      }
      expect(stranger.types()).toEqual(["AUTH_RESULT"]);
      expect(unauthenticated.sent).toEqual([]);
      // 화면으로 나가는 메시지에는 대상자 ID(권한 확인용)가 들어 있지 않다
      expect(JSON.stringify(worker.sent.at(-1))).not.toContain(recipientId);
    });

    it("접근 토큰이 만료된 연결에는 (다시 AUTH하기 전까지) 보내지 않는다", async () => {
      const gateway = makeGateway();
      await gateway.start();
      allowed.set(`worker:${recipientId}`, true);
      const socket = new FakeSocket();
      const conn = gateway.connect(socket);
      const expiresAt = scheduler.now() + 60_000;
      await conn.receive(msg("AUTH", { token: userToken("worker", "CARE_WORKER", expiresAt) }));
      scheduler.setNow(expiresAt + 1_000); // 만료됐고 60초 안
      await publish();
      expect(socket.types()).toEqual(["AUTH_RESULT"]);
      await conn.receive(msg("AUTH", { token: userToken("worker", "CARE_WORKER", scheduler.now() + 60_000) }));
      await publish();
      expect(socket.types()).toEqual(["AUTH_RESULT", "AUTH_RESULT", "INCIDENT_UPDATED"]);
    });

    it("서버 2대: 한 서버에서 낸 알림이 다른 서버에 붙은 권한 있는 연결에만 간다", async () => {
      const serverA = makeGateway({ redis: hub.client() });
      const serverB = makeGateway({ redis: hub.client() });
      await serverA.start();
      await serverB.start();
      allowed.set(`worker:${recipientId}`, true);
      const open = async (gateway: typeof serverA, userId: string) => {
        const socket = new FakeSocket();
        await gateway.connect(socket).receive(msg("AUTH", { token: userToken(userId, "CARE_WORKER", scheduler.now() + 3_600_000) }));
        return socket;
      };
      const onB = await open(serverB, "worker");
      const strangerOnB = await open(serverB, "stranger");
      const onA = await open(serverA, "worker");

      await publish(hub.client()); // 서버 A가 낸 것으로 봐도 같은 버스
      expect(onB.types()).toEqual(["AUTH_RESULT", "INCIDENT_UPDATED"]);
      expect(onA.types()).toEqual(["AUTH_RESULT", "INCIDENT_UPDATED"]);
      expect(strangerOnB.types()).toEqual(["AUTH_RESULT"]);
    });

    it("알 수 없는 버스 메시지와 권한 확인 실패는 연결을 끊지 않고 보내지도 않는다", async () => {
      const gateway = makeGateway({
        canViewRecipient: async () => {
          throw new Error("DB 장애");
        },
      });
      await gateway.start();
      const socket = new FakeSocket();
      await gateway.connect(socket).receive(msg("AUTH", { token: userToken("worker", "CARE_WORKER", scheduler.now() + 3_600_000) }));
      await hub.client().publish(REALTIME_CHANNEL, "{broken");
      await publish();
      expect(socket.types()).toEqual(["AUTH_RESULT"]);
      expect(socket.closed).toBeNull();
    });
  });

  describe("기기 연결", () => {
    it("기기 토큰으로 AUTH하면 연결 표시를 남기고 현재 상태(사건 모드)를 보낸다", async () => {
      const incidentId = randomUUID();
      commands = [{ type: "INCIDENT_MODE_START", payload: { incidentId } }];
      const gateway = makeGateway();
      const socket = new FakeSocket();
      await gateway.connect(socket).receive(msg("AUTH", { token: deviceToken(deviceId) }));
      expect(socket.types()).toEqual(["AUTH_RESULT", "INCIDENT_MODE_START"]);
      expect(socket.sent[1]?.payload).toEqual({ incidentId });
      expect(await isDeviceConnected(hub.client(), deviceId)).toBe(true);
      expect(hub.ttlSec(devicePresenceKey(deviceId))).toBe(config.realtime.ws_ping_interval_sec * 3);
    });

    it("끊었다 다시 연결해 AUTH를 마치면 현재 상태를 다시 보낸다", async () => {
      const incidentId = randomUUID();
      commands = [{ type: "INCIDENT_MODE_START", payload: { incidentId } }];
      const gateway = makeGateway();
      const first = new FakeSocket();
      const firstConn = gateway.connect(first);
      await firstConn.receive(msg("AUTH", { token: deviceToken(deviceId) }));
      firstConn.closed();
      await settle();
      expect(await isDeviceConnected(hub.client(), deviceId)).toBe(false);

      const second = new FakeSocket();
      await gateway.connect(second).receive(msg("AUTH", { token: deviceToken(deviceId) }));
      expect(second.types()).toEqual(["AUTH_RESULT", "INCIDENT_MODE_START"]);
      expect(await isDeviceConnected(hub.client(), deviceId)).toBe(true);
    });

    it("사건 모드가 아니면 AUTH_RESULT만 보낸다", async () => {
      const socket = new FakeSocket();
      await makeGateway().connect(socket).receive(msg("AUTH", { token: deviceToken(deviceId) }));
      expect(socket.types()).toEqual(["AUTH_RESULT"]);
    });

    it("폐기된 기기 토큰은 거부한다", async () => {
      revoked.add(deviceId);
      const socket = new FakeSocket();
      await makeGateway().connect(socket).receive(msg("AUTH", { token: deviceToken(deviceId) }));
      expect(socket.sent[0]?.payload).toMatchObject({ isOk: false, reason: "DEVICE_TOKEN_REVOKED" });
      expect(socket.closed?.code).toBe(CLOSE.AUTH_FAILED);
    });

    it("같은 기기가 다시 붙으면 옛 연결을 닫고, 옛 연결이 늦게 닫혀도 새 연결 표시를 지우지 않는다", async () => {
      const gateway = makeGateway();
      const first = new FakeSocket();
      const firstConn = gateway.connect(first);
      await firstConn.receive(msg("AUTH", { token: deviceToken(deviceId) }));
      const second = new FakeSocket();
      await gateway.connect(second).receive(msg("AUTH", { token: deviceToken(deviceId) }));
      expect(first.closed).toEqual({ code: CLOSE.REPLACED, reason: "REPLACED" });
      firstConn.closed();
      await settle();
      expect(await isDeviceConnected(hub.client(), deviceId)).toBe(true);
    });

    it("AUTH를 처리하는 사이 연결이 끊기면 ping 타이머와 연결 표시를 남기지 않는다", async () => {
      const base = hub.client();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let markStarted!: () => void;
      const marking = new Promise<void>((resolve) => (markStarted = resolve));
      // 연결 표시를 쓰는 동안(Redis 왕복) 소켓이 닫히는 상황
      const redis = {
        ...base,
        async set(key: string, value: string, options?: { exSec?: number }) {
          markStarted();
          await gate;
          await base.set(key, value, options);
        },
      };
      const gateway = makeGateway({ redis });
      const conn = gateway.connect(new FakeSocket());
      const auth = conn.receive(msg("AUTH", { token: deviceToken(deviceId) }, scheduler));
      await marking;
      conn.closed();
      release();
      await auth;
      expect(scheduler.pendingCount()).toBe(0);
      expect(await isDeviceConnected(hub.client(), deviceId)).toBe(false);
      expect(gateway.stats()).toEqual({ connections: 0, devices: 0 });
    });

    it("연결 표시를 남기지 못해도(Redis 장애) 기기 인증은 이어 간다", async () => {
      const base = hub.client();
      const redis = { ...base, set: () => Promise.reject(new Error("redis down")) };
      const socket = new FakeSocket();
      await makeGateway({ redis }).connect(socket).receive(msg("AUTH", { token: deviceToken(deviceId) }, scheduler));
      expect(socket.sent[0]).toMatchObject({ type: "AUTH_RESULT", payload: { isOk: true } });
      expect(socket.closed).toBeNull();
    });

    it("인증한 기기의 SKELETON_FRAME만 처리한다. 인증 전 좌표는 끊는다", async () => {
      const gateway = makeGateway();
      const frame = { incidentId: randomUUID(), deviceId, posture: "LYING", lm: null, recheckRequestId: null, seq: 0 };
      const before = new FakeSocket();
      await gateway.connect(before).receive(msg("SKELETON_FRAME", frame));
      expect(before.closed?.code).toBe(CLOSE.AUTH_FAILED);
      expect(frames).toHaveLength(0);

      const socket = new FakeSocket();
      const conn = gateway.connect(socket);
      await conn.receive(msg("AUTH", { token: deviceToken(deviceId) }));
      await conn.receive(msg("SKELETON_FRAME", frame));
      expect(frames).toEqual([frame]);
    });

    it("사용자 연결이 보낸 SKELETON_FRAME은 처리하지 않는다", async () => {
      const socket = new FakeSocket();
      const conn = makeGateway().connect(socket);
      await conn.receive(msg("AUTH", { token: userToken("u1", "CARE_WORKER", scheduler.now() + 60_000) }));
      await conn.receive(msg("SKELETON_FRAME", { incidentId: randomUUID(), deviceId, posture: "LYING", lm: null, recheckRequestId: null, seq: 0 }));
      expect(frames).toHaveLength(0);
    });

    it("버스의 기기 지시는 그 기기가 붙은 서버에서만 그 기기에 간다", async () => {
      const serverA = makeGateway({ redis: hub.client() });
      const serverB = makeGateway({ redis: hub.client() });
      await serverA.start();
      await serverB.start();
      const otherDevice = randomUUID();
      const connect = async (gateway: typeof serverA, id: string) => {
        const socket = new FakeSocket();
        await gateway.connect(socket).receive(msg("AUTH", { token: deviceToken(id) }));
        return socket;
      };
      const mine = await connect(serverA, deviceId);
      const other = await connect(serverB, otherDevice);
      const incidentId = randomUUID();
      await hub.client().publish(
        REALTIME_CHANNEL,
        JSON.stringify({ kind: "DEVICE_COMMAND", deviceIds: [deviceId], type: "INCIDENT_MODE_STOP", payload: { incidentId }, traceId: "t" }),
      );
      await settle();
      expect(mine.types()).toEqual(["AUTH_RESULT", "INCIDENT_MODE_STOP"]);
      expect(other.types()).toEqual(["AUTH_RESULT"]);
    });
  });

  it("Redis 구독이 끝나지 않아도 연결과 인증은 되고, 그 사이 stop하면 늦게 끝난 구독을 바로 해제한다", async () => {
    const base = hub.client();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let isUnsubscribed = false;
    const redis = {
      ...base,
      async subscribe(channel: string, handler: (message: string) => void) {
        await gate; // Redis가 꺼져 있어 붙을 때까지 끝나지 않음
        const stop = await base.subscribe(channel, handler);
        return async () => {
          isUnsubscribed = true;
          await stop();
        };
      },
    };
    const gateway = makeGateway({ redis });
    const started = gateway.start();
    const socket = new FakeSocket();
    const ttlMs = config.auth.access_token_ttl_min * 60_000;
    await gateway.connect(socket).receive(msg("AUTH", { token: userToken("u1", "CARE_WORKER", scheduler.now() + ttlMs) }, scheduler));
    expect(socket.sent[0]).toMatchObject({ type: "AUTH_RESULT", payload: { isOk: true } });
    await gateway.stop();
    release();
    await started;
    expect(isUnsubscribed).toBe(true);
  });

  it("Redis 구독이 실패해도 start는 던지지 않는다", async () => {
    const redis = { ...hub.client(), subscribe: () => Promise.reject(new Error("redis down")) };
    await expect(makeGateway({ redis }).start()).resolves.toBeUndefined();
  });

  describe("토큰을 폐기한 기기의 연결 닫기 (#94)", () => {
    it("폐기를 알리면 다른 서버에 붙어 있는 그 기기의 연결도 바로 닫히고, 다른 기기의 연결은 남는다", async () => {
      // 서버 두 대가 같은 Redis 채널을 봅니다. 기기는 A에 붙어 있고 폐기 요청은 B가 받습니다.
      const serverA = makeGateway();
      const serverB = makeGateway();
      await serverA.start();
      await serverB.start();
      const otherDeviceId = randomUUID();
      const socket = new FakeSocket();
      const otherSocket = new FakeSocket();
      await serverA.connect(socket).receive(msg("AUTH", { token: deviceToken(deviceId) }, scheduler));
      await serverA.connect(otherSocket).receive(msg("AUTH", { token: deviceToken(otherDeviceId) }, scheduler));
      expect(serverA.stats().devices).toBe(2);

      await serverB.disconnectDevices([deviceId], "trace-revoke");
      await settle();

      expect(socket.closed).toEqual({ code: CLOSE.AUTH_FAILED, reason: "DEVICE_TOKEN_REVOKED" });
      expect(socket.sent.at(-1)).toMatchObject({ type: "AUTH_RESULT", payload: { isOk: false, reason: "DEVICE_TOKEN_REVOKED" } });
      expect(otherSocket.closed).toBeNull();
      expect(serverA.stats().devices).toBe(1);
      expect(await isDeviceConnected(hub.client(), deviceId)).toBe(false);
      await serverA.stop();
      await serverB.stop();
    });

    it("닫힌 뒤 폐기된 토큰으로 다시 붙으면 `DEVICE_TOKEN_REVOKED`로 거부한다", async () => {
      const gateway = makeGateway();
      await gateway.start();
      const socket = new FakeSocket();
      await gateway.connect(socket).receive(msg("AUTH", { token: deviceToken(deviceId) }, scheduler));
      revoked.add(deviceId);
      await gateway.disconnectDevices([deviceId], "trace-revoke");
      await settle();
      expect(socket.closed?.reason).toBe("DEVICE_TOKEN_REVOKED");

      const again = new FakeSocket();
      await gateway.connect(again).receive(msg("AUTH", { token: deviceToken(deviceId) }, scheduler));
      expect(again.closed).toEqual({ code: CLOSE.AUTH_FAILED, reason: "DEVICE_TOKEN_REVOKED" });
      await gateway.stop();
    });
  });

  it("stop은 모든 연결을 닫고 구독을 끝낸다", async () => {
    const gateway = makeGateway();
    await gateway.start();
    const socket = new FakeSocket();
    gateway.connect(socket);
    await gateway.stop();
    expect(socket.closed?.code).toBe(1001);
    expect(gateway.stats().connections).toBe(0);
  });
});
