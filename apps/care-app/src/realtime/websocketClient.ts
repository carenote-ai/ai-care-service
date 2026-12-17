// 사용자 WebSocket(명세 06장 5, 개발 가이드 4 "푸시·연결").
// - 연결 뒤 5초 안에 첫 메시지로 `AUTH`(토큰은 주소가 아니라 본문)
// - `PING`에는 `PONG`
// - 끊기면 백오프 + 지터로 다시 연결(서버가 다시 켜질 때 모든 기기가 동시에 붙지 않게 함)
import { WsMessage } from "@ai-care/contracts";
import type { IncidentUpdate, LiveClosed, RealtimeSource } from "./types.js";

/**
 * 재연결 간격은 명세 01장 "재연결" 줄(1초 → 2초 → 4초 … 최대 60초, ±30%, `[확정]` 규약 7-2)의 값입니다.
 * `config/detection.yaml`에 이 값의 키가 없어(`ws_ping_interval_sec`만 있음) 키를 지어내지 않고 여기에 상수로 둡니다.
 * 키가 생기면 설정에서 읽도록 바꿉니다(PR 본문 "확인이 필요한 점").
 */
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 60_000;
const JITTER = 0.3;

/** `attempt`번째(0부터) 재연결 전의 대기 시간. `random`은 0~1입니다. */
export function backoffDelayMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.min(attempt, 30));
  const jitter = 1 + (random() * 2 - 1) * JITTER;
  return Math.round(Math.min(MAX_DELAY_MS, base) * jitter);
}

interface SocketLike {
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(): void;
}

export interface WebSocketRealtimeOptions {
  /** `wss://<도메인>/api/v1/realtime` */
  url: string;
  /** 지금 접근 토큰. 없으면(로그인 전) 연결하지 않습니다. */
  getToken: () => string | null;
  /** 접근 토큰이 바뀔 때 부르는 함수를 등록합니다(새 토큰으로 `AUTH`를 다시 보냄). 지우는 함수를 돌려줍니다. */
  onTokenChange?: (listener: () => void) => () => void;
  /** 인증이 거절됐을 때 접근 토큰을 갱신합니다. */
  refreshToken?: () => Promise<boolean>;
  WebSocketImpl?: new (url: string) => SocketLike;
  random?: () => number;
}

const OPEN = 1;

function traceId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `app-${Date.now()}`;
}

export function createWebSocketRealtime(options: WebSocketRealtimeOptions): RealtimeSource {
  const Impl = options.WebSocketImpl ?? (globalThis.WebSocket as unknown as new (url: string) => SocketLike);
  const random = options.random ?? Math.random;
  const listeners = new Set<(update: IncidentUpdate) => void>();
  const authListeners = new Set<() => void>();
  const liveClosedListeners = new Set<(closed: LiveClosed) => void>();
  let socket: SocketLike | null = null;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribeToken: (() => void) | null = null;

  function send(type: "AUTH" | "PONG", payload: Record<string, unknown>) {
    if (!socket || socket.readyState !== OPEN) return;
    socket.send(JSON.stringify({ type, ts: new Date().toISOString(), traceId: traceId(), payload }));
  }

  function authenticate() {
    const token = options.getToken();
    if (token) send("AUTH", { token });
  }

  function scheduleReconnect() {
    if (listeners.size === 0 || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, backoffDelayMs(attempt++, random));
  }

  function connect() {
    if (listeners.size === 0 || socket) return;
    // 로그인 전에는 연결하지 않습니다. 토큰이 생기면 `onTokenChange`가 다시 부릅니다.
    if (!options.getToken()) return;
    const ws = new Impl(options.url);
    socket = ws;
    ws.onopen = () => authenticate();
    ws.onmessage = (event) => {
      let raw: unknown;
      try {
        raw = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const parsed = WsMessage.safeParse(raw);
      if (!parsed.success) return;
      const message = parsed.data;
      if (message.type === "PING") send("PONG", {});
      else if (message.type === "AUTH_RESULT") {
        if (message.payload.isOk) {
          attempt = 0;
          for (const listener of [...authListeners]) listener();
        } else {
          // 거절: 토큰이 만료됐을 수 있으니 갱신하고 이 연결을 닫아 백오프로 다시 시도합니다.
          void (options.refreshToken?.() ?? Promise.resolve(false)).finally(() => ws.close());
        }
      } else if (message.type === "INCIDENT_UPDATED") {
        for (const listener of [...listeners]) listener(message.payload);
      } else if (message.type === "LIVE_CLOSED") {
        for (const listener of [...liveClosedListeners]) listener(message.payload);
      }
    };
    ws.onclose = () => {
      if (socket === ws) socket = null;
      scheduleReconnect();
    };
    ws.onerror = () => {
      // 오류 뒤에는 `onclose`가 이어서 불립니다.
    };
  }

  function disconnect() {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    attempt = 0;
    unsubscribeToken?.();
    unsubscribeToken = null;
    const ws = socket;
    socket = null;
    if (ws) {
      ws.onclose = null;
      ws.close();
    }
  }

  return {
    onAuthenticated(listener) {
      authListeners.add(listener);
      return () => authListeners.delete(listener);
    },
    onLiveClosed(listener) {
      liveClosedListeners.add(listener);
      return () => liveClosedListeners.delete(listener);
    },
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        unsubscribeToken =
          options.onTokenChange?.(() => {
            if (socket?.readyState === OPEN) authenticate();
            else if (!socket && !retryTimer) connect();
          }) ?? null;
        connect();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) disconnect();
      };
    },
  };
}
