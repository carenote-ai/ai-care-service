import { randomUUID } from "node:crypto";
import { WsMessage, type Role } from "@ai-care/contracts";
import type { DetectionConfig, Logger } from "@ai-care/shared";
import {
  clearDevicePresence,
  markDeviceConnected,
  parseBusMessage,
  REALTIME_CHANNEL,
  type RealtimeBusMessage,
  type RedisLike,
} from "@ai-care/shared/realtime";
import type { DeviceTokenVerifier } from "../devices/device-token.js";
import type { DeviceCommand } from "./incident-mode.service.js";
import type { FrameDevice, FrameOutcome } from "./recheck.service.js";
import type { Scheduler } from "./scheduler.js";
import type { UserTokenVerifier } from "./user-token.js";

// WebSocket 연결 관리 (명세 06장 5, 이슈 #101). 연결 방식(Fastify 플러그인)과 따로 두어 가짜 소켓과 가짜 시계로 시험합니다.
//
// 사용자 연결(담당자·보호자·관리자): 첫 메시지 `AUTH`(5초 안) → `INCIDENT_UPDATED`. 접근 토큰이 만료되기 전에 앱이 새 토큰으로 `AUTH`를 다시 보내고,
//   만료 뒤 60초 안에 다시 인증하지 않으면 끊습니다.
// 기기 연결(감지 폰): 첫 메시지 `AUTH`(기기 토큰, 5초 안) → 서버가 현재 상태를 보냄 → `SKELETON_FRAME`. 기기 토큰은 만료가 없습니다.
// 서버 여러 대: 화면·기기로 나가는 메시지는 모두 Redis pub/sub으로 받아 자기 연결에 전합니다.
// 실시간 열람 구독(#182): `SUBSCRIBE`는 열람 토큰 API가 준 1회용 `wsTicket`으로만 받고, 열람 시간이 끝났거나 사건이 끝나면(`LIVE_CLOSED`) 구독을 끊습니다.
//   좌표 중계와 화면은 #184가 더합니다. 구독이 끝나면 몇 초 봤는지를 `onLiveViewEnded`로 넘겨 감사 로그에 남깁니다(F-LIVE-05).

/**
 * 첫 `AUTH`를 기다리는 시간. 명세 6장 5의 5초(`[제안]`)이고 설정 키가 없어 상수로 둡니다(PR 본문에 적음).
 */
export const AUTH_TIMEOUT_SEC = 5;
/** 접근 토큰이 만료된 뒤 다시 `AUTH`를 기다리는 시간. 명세 6장 5의 60초(`[제안]`)이고 설정 키가 없어 상수로 둡니다. */
export const REAUTH_GRACE_SEC = 60;
/** 연결 끊김 사유 코드(WebSocket 닫힘 코드는 4000번대 사용자 정의) */
export const CLOSE = {
  BAD_REQUEST: 4400,
  AUTH_FAILED: 4401,
  PING_TIMEOUT: 4408,
  REPLACED: 4409,
} as const;
/** 구독을 받지 않을 때 보내는 `LIVE_CLOSED`의 사유. 명세에 구독 거부 응답이 없어 열람 종료로 알립니다(PR 본문 "확인이 필요한 점"). */
const SUBSCRIBE_REJECTED_REASON = "TIME_OVER";
const OPEN_STATE = 1;

export interface WsSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readonly readyState?: number;
}

export interface GatewayDeps {
  config: Pick<DetectionConfig, "realtime">;
  scheduler: Scheduler;
  redis: RedisLike;
  logger: Logger;
  verifyUserToken: UserTokenVerifier;
  verifyDeviceToken: DeviceTokenVerifier;
  /** 기기 토큰이 가리키는 기기. 없거나 토큰 식별자가 다르면 null */
  findDevice(deviceId: string, tokenId: string): Promise<(FrameDevice & { isActive: boolean }) | null>;
  canViewRecipient(user: { userId: string; role: Role }, recipientId: string): Promise<boolean>;
  /** 기기가 `AUTH`를 마쳤을 때 보내 줄 현재 상태(사건 모드, 재확인 요청, 영상 송출 #185) */
  currentCommands(recipientId: string, deviceId: string): Promise<DeviceCommand[]>;
  handleFrame(device: FrameDevice, message: Extract<WsMessage, { type: "SKELETON_FRAME" }>): Promise<FrameOutcome>;
  /** 실시간 열람 구독(#182). 없으면 `SUBSCRIBE`를 받지 않습니다. */
  live?: LiveSubscriptionDeps;
}

export interface LiveSubscriptionDeps {
  /** 1회용 `wsTicket`을 씁니다. 처음 쓰는 유효한 티켓이면 발급받은 사람과 사건, 아니면(만료·이미 씀·모름) null */
  consumeTicket(ticket: string): Promise<{ userId: string; incidentId: string } | null>;
  /** 지금 이 사건의 열람이 열려 있는지(방이 닫히지 않았고 만료 전). DB 시각으로 봅니다. */
  isLiveOpen(incidentId: string): Promise<boolean>;
  /** 구독이 끝났을 때(구독 해제, 열람 종료, 연결 끊김). 던지지 않아야 합니다. */
  onViewEnded(input: { userId: string; incidentId: string; startedAt: Date; endedAt: Date; traceId: string }): Promise<void>;
}

export type ConnectionKind = "USER" | "DEVICE";

interface UserSession {
  kind: "USER";
  userId: string;
  role: Role;
  expiresAtMs: number;
  /** 실시간 열람을 구독 중인 사건과 구독을 시작한 시각(ms) */
  liveSubscriptions: Map<string, number>;
}
interface DeviceSession {
  kind: "DEVICE";
  device: FrameDevice;
}

interface Connection {
  id: string;
  socket: WsSocket;
  session: UserSession | DeviceSession | null;
  isClosed: boolean;
  awaitingPong: boolean;
  cancelAuthTimer: (() => void) | null;
  cancelExpiryTimer: (() => void) | null;
  cancelPing: (() => void) | null;
  /** 같은 연결의 메시지를 받은 순서대로 처리하려는 줄(좌표의 순번이 뒤바뀌지 않게) */
  queue: Promise<void>;
}

export interface ConnectionHandle {
  /** 받은 메시지 한 건(문자열). 순서대로 처리합니다. */
  receive(raw: string): Promise<void>;
  /** 소켓이 닫혔을 때 */
  closed(): void;
}

export function createRealtimeGateway(deps: GatewayDeps) {
  const { scheduler, redis, logger } = deps;
  const pingMs = deps.config.realtime.ws_ping_interval_sec * 1000;
  // 연결 표시는 ping 세 번 동안 살아 있어, 한두 번 놓쳐도 끊김으로 보지 않습니다.
  const presenceTtlSec = deps.config.realtime.ws_ping_interval_sec * 3;
  const connections = new Set<Connection>();
  const deviceConnections = new Map<string, Connection>();
  let unsubscribe: (() => Promise<void>) | null = null;
  let isStopping = false;

  function send(conn: Connection, type: WsMessage["type"], payload: Record<string, unknown>, traceId?: string): void {
    if (conn.isClosed || (conn.socket.readyState !== undefined && conn.socket.readyState !== OPEN_STATE)) {
      return;
    }
    conn.socket.send(JSON.stringify({ type, ts: new Date(scheduler.now()).toISOString(), traceId: traceId ?? randomUUID(), payload }));
  }

  function close(conn: Connection, code: number, reason: string, options: { keepPresence?: boolean } = {}): void {
    if (conn.isClosed) {
      return;
    }
    teardown(conn, options);
    try {
      conn.socket.close(code, reason);
    } catch {
      // 이미 닫힌 소켓
    }
  }

  function teardown(conn: Connection, options: { keepPresence?: boolean } = {}): void {
    conn.isClosed = true;
    conn.cancelAuthTimer?.();
    conn.cancelExpiryTimer?.();
    conn.cancelPing?.();
    conn.cancelAuthTimer = conn.cancelExpiryTimer = conn.cancelPing = null;
    connections.delete(conn);
    if (conn.session?.kind === "USER") {
      for (const incidentId of [...conn.session.liveSubscriptions.keys()]) {
        endLiveSubscription(conn, incidentId, randomUUID());
      }
    }
    if (conn.session?.kind === "DEVICE" && deviceConnections.get(conn.session.device.id) === conn) {
      deviceConnections.delete(conn.session.device.id);
      if (!options.keepPresence) {
        void clearDevicePresence(redis, conn.session.device.id, conn.id).catch(() => undefined);
      }
    }
  }

  function startPing(conn: Connection): void {
    if (conn.isClosed) {
      return;
    }
    conn.cancelPing?.();
    conn.awaitingPong = false;
    conn.cancelPing = scheduler.every(pingMs, () => {
      if (conn.awaitingPong) {
        // 지난 `PING`에 아무 답이 없었음 → 끊긴 연결
        close(conn, CLOSE.PING_TIMEOUT, "PING_TIMEOUT");
        return;
      }
      conn.awaitingPong = true;
      send(conn, "PING", {});
      if (conn.session?.kind === "DEVICE") {
        void markDeviceConnected(redis, conn.session.device.id, conn.id, presenceTtlSec).catch(() => undefined);
      }
    });
  }

  function scheduleExpiry(conn: Connection, expiresAtMs: number): void {
    conn.cancelExpiryTimer?.();
    const delay = Math.max(0, expiresAtMs + REAUTH_GRACE_SEC * 1000 - scheduler.now());
    conn.cancelExpiryTimer = scheduler.after(delay, () => close(conn, CLOSE.AUTH_FAILED, "AUTH_EXPIRED"));
  }

  const fail = (conn: Connection, reason: string, options: { closeConnection: boolean }) => {
    send(conn, "AUTH_RESULT", { isOk: false, reason });
    if (options.closeConnection) {
      close(conn, CLOSE.AUTH_FAILED, reason);
    }
  };

  async function authenticate(conn: Connection, token: string): Promise<void> {
    const isFirst = conn.session === null;
    const userClaims = deps.verifyUserToken(token);
    if (userClaims) {
      if (userClaims.role === "RECIPIENT") {
        return fail(conn, "AUTH_ROLE_FORBIDDEN", { closeConnection: isFirst });
      }
      if (userClaims.expiresAt.getTime() <= scheduler.now()) {
        return fail(conn, "AUTH_TOKEN_EXPIRED", { closeConnection: isFirst });
      }
      if (conn.session && (conn.session.kind !== "USER" || conn.session.userId !== userClaims.userId)) {
        // 같은 연결에서 다른 사람으로 바꾸지 않습니다.
        return fail(conn, "AUTH_TOKEN_INVALID", { closeConnection: true });
      }
      conn.cancelAuthTimer?.();
      conn.cancelAuthTimer = null;
      conn.session = {
        kind: "USER",
        userId: userClaims.userId,
        role: userClaims.role,
        expiresAtMs: userClaims.expiresAt.getTime(),
        liveSubscriptions: conn.session?.kind === "USER" ? conn.session.liveSubscriptions : new Map(),
      };
      scheduleExpiry(conn, conn.session.expiresAtMs);
      if (isFirst) {
        startPing(conn);
      }
      send(conn, "AUTH_RESULT", { isOk: true, reason: null });
      return;
    }

    const deviceClaims = deps.verifyDeviceToken(token);
    const device = deviceClaims ? await deps.findDevice(deviceClaims.deviceId, deviceClaims.tokenId) : null;
    if (!deviceClaims || !device) {
      return fail(conn, "AUTH_TOKEN_INVALID", { closeConnection: isFirst });
    }
    if (!device.isActive) {
      return fail(conn, "DEVICE_TOKEN_REVOKED", { closeConnection: isFirst });
    }
    if (conn.isClosed) {
      return;
    }
    if (conn.session && (conn.session.kind !== "DEVICE" || conn.session.device.id !== device.id)) {
      return fail(conn, "AUTH_TOKEN_INVALID", { closeConnection: true });
    }
    const previous = deviceConnections.get(device.id);
    if (previous && previous !== conn) {
      // 같은 기기가 다시 붙었는데 옛 연결이 아직 남아 있는 경우. 새 연결만 남깁니다.
      // 연결 표시는 새 연결이 이어받으므로 지우지 않습니다.
      close(previous, CLOSE.REPLACED, "REPLACED", { keepPresence: true });
    }
    conn.cancelAuthTimer?.();
    conn.cancelAuthTimer = null;
    conn.session = { kind: "DEVICE", device: { id: device.id, recipientId: device.recipientId, tokenId: device.tokenId } };
    deviceConnections.set(device.id, conn);
    // 연결 표시를 남기지 못해도(Redis 장애) 인증은 이어 갑니다. 그동안 이 기기에는 FCM `CHECK_STATE`로 알립니다.
    await markDeviceConnected(redis, device.id, conn.id, presenceTtlSec).catch((error: unknown) =>
      logger.warn("기기 연결 표시를 남기지 못함", { deviceId: device.id, reason: error instanceof Error ? error.name : "UNKNOWN" }),
    );
    if (conn.isClosed) {
      // 연결 표시를 쓰는 사이 소켓이 닫힘. 정리(teardown)는 이미 끝났으므로 방금 쓴 연결 표시만 지우고 ping을 걸지 않습니다.
      await clearDevicePresence(redis, device.id, conn.id).catch(() => undefined);
      return;
    }
    if (isFirst) {
      startPing(conn);
    }
    send(conn, "AUTH_RESULT", { isOk: true, reason: null });
    // 다시 연결해 `AUTH`를 마치면 서버가 현재 상태를 다시 보냅니다(명세 06장 5).
    for (const command of await deps.currentCommands(device.recipientId, device.id)) {
      send(conn, command.type, command.payload);
    }
  }

  /**
   * `SUBSCRIBE`: 사용자 연결이고, 1회용 티켓이 처음 쓰이는 것이며, 티켓의 사람·사건이 이 연결·요청과 같고, 열람이 아직 열려 있을 때만 받습니다.
   * 하나라도 어긋나면 구독하지 않고 `LIVE_CLOSED`를 보냅니다. 거부 사유(티켓 값 포함)는 연결·로그에 남기지 않습니다.
   */
  async function subscribeLive(conn: Connection, incidentId: string, ticket: string, traceId: string): Promise<void> {
    const session = conn.session;
    if (session?.kind !== "USER" || !deps.live) {
      return;
    }
    if (session.liveSubscriptions.has(incidentId)) {
      return;
    }
    const claim = await deps.live.consumeTicket(ticket);
    const reject = () => {
      logger.info("실시간 열람 구독을 받지 않음", { traceId, incidentId, hasClaim: claim !== null });
      send(conn, "LIVE_CLOSED", { incidentId, reason: SUBSCRIBE_REJECTED_REASON }, traceId);
    };
    if (conn.isClosed || session.liveSubscriptions.has(incidentId)) {
      return;
    }
    if (claim === null || claim.userId !== session.userId || claim.incidentId !== incidentId) {
      reject();
      return;
    }
    // 열려 있는지 보는 동안 버스의 `LIVE_CLOSED`를 놓치지 않도록 구독을 먼저 걸어 둡니다.
    // 그 사이 닫히면 `deliver`가 알리고 구독을 지우므로, 확인이 끝났을 때 구독이 없으면 그대로 끝냅니다.
    session.liveSubscriptions.set(incidentId, scheduler.now());
    const isOpen = await deps.live.isLiveOpen(incidentId);
    if (conn.isClosed || !session.liveSubscriptions.has(incidentId)) {
      return;
    }
    if (!isOpen) {
      session.liveSubscriptions.delete(incidentId); // 본 적이 없으므로 본 시간을 남기지 않습니다.
      reject();
    }
  }

  /** 구독을 끝내고 본 시간을 넘깁니다. 구독 중이 아니면 아무것도 하지 않습니다. */
  function endLiveSubscription(conn: Connection, incidentId: string, traceId: string): void {
    const session = conn.session;
    if (session?.kind !== "USER") {
      return;
    }
    const startedAtMs = session.liveSubscriptions.get(incidentId);
    if (startedAtMs === undefined) {
      return;
    }
    session.liveSubscriptions.delete(incidentId);
    void deps.live
      ?.onViewEnded({ userId: session.userId, incidentId, startedAt: new Date(startedAtMs), endedAt: new Date(scheduler.now()), traceId })
      .catch(() => undefined);
  }

  async function handle(conn: Connection, raw: string): Promise<void> {
    if (conn.isClosed) {
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return conn.session ? undefined : close(conn, CLOSE.BAD_REQUEST, "BAD_MESSAGE");
    }
    const parsed = WsMessage.safeParse(json);
    if (!parsed.success) {
      // 형식이 틀린 메시지는 값을 로그에 남기지 않고 버립니다. 인증 전이면 끊습니다.
      return conn.session ? undefined : close(conn, CLOSE.BAD_REQUEST, "BAD_MESSAGE");
    }
    const message = parsed.data;
    conn.awaitingPong = false; // 무엇이든 받았으면 살아 있는 연결입니다.

    if (!conn.session && message.type !== "AUTH") {
      return close(conn, CLOSE.AUTH_FAILED, "AUTH_REQUIRED");
    }
    switch (message.type) {
      case "AUTH":
        return authenticate(conn, message.payload.token);
      case "PONG":
        return;
      case "SKELETON_FRAME":
        if (conn.session?.kind === "DEVICE") {
          const outcome = await deps.handleFrame(conn.session.device, message);
          if (outcome.kind === "ACCEPTED") {
            await relayFrame(message.payload, message.traceId);
          }
        }
        return;
      case "SUBSCRIBE":
        return subscribeLive(conn, message.payload.incidentId, message.payload.wsTicket, message.traceId);
      case "UNSUBSCRIBE":
        if (conn.session?.kind === "USER") {
          endLiveSubscription(conn, message.payload.incidentId, message.traceId);
        }
        return;
      default:
        // 서버 → 연결 방향의 메시지는 받아도 무시합니다.
        logger.debug("처리하지 않는 실시간 메시지", { messageType: message.type });
    }
  }

  /** 화면에 나가는 좌표는 허용 목록의 필드만 싣습니다. 기기가 덧붙인 필드는 넘기지 않습니다(재확인 요청 번호·순번은 판정용이라 뺍니다). */
  function allowedFramePayload(p: Extract<WsMessage, { type: "SKELETON_FRAME" }>["payload"]) {
    return { incidentId: p.incidentId, deviceId: p.deviceId, posture: p.posture, lm: p.lm, recheckRequestId: null, seq: p.seq };
  }

  /** 받아들인 좌표를 서버 사이 채널로 보내, 이 사건을 구독한 화면이 어느 서버에 붙어 있어도 받게 합니다(F-LIVE-02 4번). 못 보내도 감지는 계속합니다. */
  async function relayFrame(payload: Extract<WsMessage, { type: "SKELETON_FRAME" }>["payload"], traceId: string): Promise<void> {
    try {
      await redis.publish(REALTIME_CHANNEL, JSON.stringify({ kind: "SKELETON_FRAME", incidentId: payload.incidentId, payload: allowedFramePayload(payload), traceId }));
    } catch (error) {
      logger.warn("실시간 좌표를 서버 사이 채널로 보내지 못함", { traceId, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  }

  async function deliver(message: RealtimeBusMessage): Promise<void> {
    if (message.kind === "SKELETON_FRAME") {
      for (const conn of connections) {
        if (conn.session?.kind === "USER" && conn.session.liveSubscriptions.has(message.incidentId)) {
          send(conn, "SKELETON_FRAME", message.payload, message.traceId);
        }
      }
      return;
    }
    if (message.kind === "DEVICE_COMMAND") {
      for (const deviceId of message.deviceIds) {
        const conn = deviceConnections.get(deviceId);
        if (conn) {
          send(conn, message.type, message.payload, message.traceId);
        }
      }
      return;
    }
    if (message.kind === "LIVE_CLOSED") {
      // 열람 종료(#182): 이 사건을 구독한 연결에 알리고 구독을 끊습니다. 연결 자체는 사건 갱신(`INCIDENT_UPDATED`)에 쓰므로 닫지 않습니다.
      for (const conn of connections) {
        if (conn.session?.kind === "USER" && conn.session.liveSubscriptions.has(message.incidentId)) {
          send(conn, "LIVE_CLOSED", { incidentId: message.incidentId, reason: message.reason }, message.traceId);
          endLiveSubscription(conn, message.incidentId, message.traceId);
        }
      }
      return;
    }
    if (message.kind === "DEVICE_DISCONNECT") {
      // 토큰을 폐기한 기기(#94): 사유를 알리고 바로 닫습니다. 이 서버에 붙어 있지 않으면 아무 일도 없습니다.
      for (const deviceId of message.deviceIds) {
        const conn = deviceConnections.get(deviceId);
        if (conn) {
          send(conn, "AUTH_RESULT", { isOk: false, reason: message.reason }, message.traceId);
          close(conn, CLOSE.AUTH_FAILED, message.reason);
        }
      }
      return;
    }
    // INCIDENT_UPDATED: 이 서버에 붙은 사용자 연결 가운데, 접근 토큰이 유효하고 그 사건을 볼 권한이 있는 연결에만 보냅니다.
    const now = scheduler.now();
    const targets = [...connections].filter((c) => c.session?.kind === "USER" && c.session.expiresAtMs > now);
    const allowed = new Map<string, boolean>();
    await Promise.all(
      targets.map(async (conn) => {
        const user = conn.session as UserSession;
        const key = `${user.userId}`;
        if (!allowed.has(key)) {
          allowed.set(key, false);
          try {
            allowed.set(key, await deps.canViewRecipient({ userId: user.userId, role: user.role }, message.recipientId));
          } catch (error) {
            logger.error("사건 열람 권한을 확인하지 못함", { traceId: message.traceId, reason: error instanceof Error ? error.name : "UNKNOWN" });
          }
        }
      }),
    );
    for (const conn of targets) {
      if (allowed.get((conn.session as UserSession).userId)) {
        send(conn, "INCIDENT_UPDATED", message.payload, message.traceId);
      }
    }
  }

  return {
    /**
     * Redis 채널을 구독합니다. 서버를 열 때 한 번 부릅니다. 던지지 않습니다.
     * Redis가 꺼져 있으면 붙을 때까지 끝나지 않으므로 부르는 쪽(서버 기동)은 기다리지 않습니다.
     */
    async start(): Promise<void> {
      try {
        const stop = await redis.subscribe(REALTIME_CHANNEL, (raw) => {
          const message = parseBusMessage(raw);
          if (!message) {
            logger.warn("알 수 없는 실시간 버스 메시지를 버림");
            return;
          }
          void deliver(message).catch((error: unknown) => logger.error("실시간 메시지를 전하지 못함", { reason: error instanceof Error ? error.name : "UNKNOWN" }));
        });
        if (isStopping) {
          // 구독이 늦게 끝났는데 서버는 이미 멈추는 중
          await stop();
          return;
        }
        unsubscribe = stop;
      } catch (error) {
        logger.error("실시간 버스를 구독하지 못함", { reason: error instanceof Error ? error.name : "UNKNOWN" });
      }
    },

    /** 새 소켓을 받습니다. 5초 안에 `AUTH`가 오지 않으면 끊습니다. */
    connect(socket: WsSocket): ConnectionHandle {
      const conn: Connection = {
        id: randomUUID(),
        socket,
        session: null,
        isClosed: false,
        awaitingPong: false,
        cancelAuthTimer: null,
        cancelExpiryTimer: null,
        cancelPing: null,
        queue: Promise.resolve(),
      };
      connections.add(conn);
      conn.cancelAuthTimer = scheduler.after(AUTH_TIMEOUT_SEC * 1000, () => close(conn, CLOSE.AUTH_FAILED, "AUTH_TIMEOUT"));
      return {
        receive(raw) {
          conn.queue = conn.queue.then(() =>
            handle(conn, raw).catch((error: unknown) => {
              logger.error("실시간 메시지 처리 실패", { reason: error instanceof Error ? error.name : "UNKNOWN" });
            }),
          );
          return conn.queue;
        },
        closed() {
          teardown(conn);
        },
      };
    },

    /**
     * 토큰을 폐기한 기기의 열린 연결을 닫습니다(#94, #308 S7 덧붙임). 서버 여러 대 가운데 어디에 붙어 있든 닫히도록 Redis 채널로 알립니다.
     * 발행에 실패하면 던집니다(부르는 쪽이 로그를 남김). 그 연결의 다음 좌표와 재연결은 토큰 확인에서 거부됩니다.
     */
    async disconnectDevices(deviceIds: readonly string[], traceId: string): Promise<void> {
      if (deviceIds.length === 0) {
        return;
      }
      const message: RealtimeBusMessage = { kind: "DEVICE_DISCONNECT", deviceIds: [...deviceIds], reason: "DEVICE_TOKEN_REVOKED", traceId };
      await redis.publish(REALTIME_CHANNEL, JSON.stringify(message));
    },

    /** 연결을 모두 닫고 구독을 끝냅니다. */
    async stop(): Promise<void> {
      isStopping = true;
      for (const conn of [...connections]) {
        close(conn, 1001, "SERVER_STOPPING");
      }
      await unsubscribe?.();
      unsubscribe = null;
    },

    /** 시험·진단용: 지금 연결 수 */
    stats: () => ({ connections: connections.size, devices: deviceConnections.size }),
  };
}

export type RealtimeGateway = ReturnType<typeof createRealtimeGateway>;
