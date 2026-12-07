import { randomUUID } from "node:crypto";
import { WsMessage } from "@ai-care/contracts";
import { API_PREFIX } from "./defaults.js";
import { SimulatorError } from "./errors.js";

// 기기 WebSocket 연결 (`wss://<도메인>/api/v1/realtime`, 규약 7장, 명세 6장 5).
// 연결 뒤 5초 안의 첫 메시지로 `AUTH`(기기 토큰)를 보냅니다. 토큰은 주소에 넣지 않습니다.
// 서버가 보내는 `PING`에는 `PONG`으로 답합니다.

export type ServerMessage = WsMessage;

/** 브라우저·Node 전역 `WebSocket`에서 쓰는 부분만 적은 모양. 시험은 가짜로 바꿔 끼웁니다. */
export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { code?: number }) => void): void;
  addEventListener(type: "error", listener: () => void): void;
}

export type SocketFactory = (url: string) => SocketLike;

/** `http://host:port` → `ws://host:port/api/v1/realtime` (https는 wss) */
export function realtimeUrl(apiUrl: string): string {
  const url = new URL(apiUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${API_PREFIX}/realtime`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

export class AuthRejectedError extends SimulatorError {
  constructor(readonly reason: string) {
    super(`실시간 연결이 인증되지 않았습니다 (${reason})`);
  }
}

export interface DeviceLink {
  send(type: "SKELETON_FRAME", payload: Record<string, unknown>): void;
  /** 서버가 보낸 메시지를 받습니다. 인증 직후 서버가 바로 보낸 현재 상태(`INCIDENT_MODE_START` 등)도 놓치지 않습니다. */
  onMessage(handler: (message: ServerMessage) => void): void;
  /** 연결이 닫힌 뒤 끝나는 약속 */
  closed: Promise<void>;
  close(): void;
}

export interface OpenLinkOptions {
  url: string;
  token: string;
  factory: SocketFactory;
  now: () => Date;
  /** `AUTH_RESULT`를 기다리는 시간(ms). 서버는 5초 안에 `AUTH`가 오지 않으면 끊습니다. */
  authTimeoutMs?: number;
  /** 시험 때 시간 제한 타이머를 가짜로 바꿉니다. */
  setTimer?: (callback: () => void, ms: number) => () => void;
}

const realTimer = (callback: () => void, ms: number): (() => void) => {
  const handle = setTimeout(callback, ms);
  return () => clearTimeout(handle);
};

export function openDeviceLink(options: OpenLinkOptions): Promise<DeviceLink> {
  const { factory, token, now } = options;
  const setTimer = options.setTimer ?? realTimer;
  const socket = factory(options.url);

  const envelope = (type: string, payload: Record<string, unknown>) => JSON.stringify({ type, ts: now().toISOString(), traceId: randomUUID(), payload });

  let handler: ((message: ServerMessage) => void) | null = null;
  const pending: ServerMessage[] = [];
  let resolveClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const link: DeviceLink = {
    send: (type, payload) => socket.send(envelope(type, payload)),
    onMessage(next) {
      handler = next;
      for (const message of pending.splice(0)) {
        next(message);
      }
    },
    closed,
    close: () => socket.close(1000, "SIMULATOR_DONE"),
  };

  return new Promise<DeviceLink>((resolve, reject) => {
    let isAuthenticated = false;
    let isSettled = false;
    const cancelTimer = setTimer(() => fail(new SimulatorError("실시간 연결 인증 응답이 오지 않았습니다")), options.authTimeoutMs ?? 10_000);

    const fail = (error: Error) => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      cancelTimer();
      try {
        socket.close(1000, "SIMULATOR_FAILED");
      } catch {
        // 이미 닫힌 소켓
      }
      reject(error);
    };

    socket.addEventListener("open", () => socket.send(envelope("AUTH", { token })));
    socket.addEventListener("error", () => fail(new SimulatorError("실시간 연결을 열지 못했습니다. API 서버 주소를 확인해 주세요")));
    socket.addEventListener("close", () => {
      resolveClosed();
      fail(new SimulatorError("인증 전에 실시간 연결이 닫혔습니다"));
    });
    socket.addEventListener("message", (event) => {
      let json: unknown;
      try {
        json = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const parsed = WsMessage.safeParse(json);
      if (!parsed.success) {
        return;
      }
      const message = parsed.data;
      if (message.type === "PING") {
        socket.send(envelope("PONG", {}));
        return;
      }
      if (!isAuthenticated) {
        if (message.type === "AUTH_RESULT") {
          if (message.payload.isOk) {
            isAuthenticated = true;
            isSettled = true;
            cancelTimer();
            resolve(link);
          } else {
            fail(new AuthRejectedError(message.payload.reason ?? "UNKNOWN"));
          }
        }
        return;
      }
      if (handler) {
        handler(message);
      } else {
        pending.push(message);
      }
    });
  });
}
