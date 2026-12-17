import { appErrorOf } from "@ai-care/shared";
import fastifyWebsocket from "@fastify/websocket";
import type { FastifyInstance } from "fastify";
import { CLOSE, type RealtimeGateway } from "./gateway.js";

// `wss://<도메인>/api/v1/realtime` (명세 06장 5). 접속 토큰은 주소가 아니라 첫 메시지 `AUTH`로만 받습니다.

/** 메시지 하나의 최대 크기. 관절 33개를 실은 `SKELETON_FRAME`은 2KB 안팎이라 넉넉히 둔 값입니다(명세에 값이 없음). */
const MAX_PAYLOAD_BYTES = 64 * 1024;
/** 토큰이 주소에 실려 오지 않게, 이런 이름의 검색어가 있으면 연결을 받지 않습니다. */
const TOKEN_QUERY_NAMES = ["token", "access_token", "accesstoken", "authorization", "jwt"];

export interface RealtimeRouteOptions {
  /**
   * 브라우저 화면이 붙을 수 있는 `Origin`(`WEB_ORIGINS`, F-LIVE-01 "접속할 때 Origin 검사", 보안 SR-14·15).
   * `Origin` 헤더가 있는데 목록에 없으면 연결을 열기 전에 403으로 거절합니다. 감지 앱처럼 `Origin`을 보내지 않는 네이티브 연결은 토큰(`AUTH`)으로만 봅니다.
   * 생략하면 검사하지 않습니다(DB 없이 도는 시험).
   */
  allowedOrigins?: readonly string[];
}

/** `Origin` 헤더를 받을 수 있는지. 헤더가 없으면(네이티브 연결) 받고, 있으면 허용 목록과 정확히 같아야 합니다(끝의 `/`는 뗌). */
export function isAllowedOrigin(origin: string | undefined, allowedOrigins: readonly string[] | undefined): boolean {
  if (allowedOrigins === undefined || origin === undefined) {
    return true;
  }
  return allowedOrigins.includes(origin.trim().replace(/\/+$/, ""));
}

export function realtimeRoutes(gateway: RealtimeGateway, options: RealtimeRouteOptions = {}) {
  return async function register(app: FastifyInstance): Promise<void> {
    await app.register(fastifyWebsocket, { options: { maxPayload: MAX_PAYLOAD_BYTES } });
    // Redis 구독은 기다리지 않습니다. Redis가 꺼져 있어도 API(낙상 접수 P0)는 열려야 하고, 붙으면 그때부터 전달합니다.
    void gateway.start();
    app.addHook("onClose", async () => {
      await gateway.stop();
    });

    app.get(
      "/realtime",
      {
        websocket: true,
        schema: { hide: true },
        // 다른 사이트의 화면이 사용자 브라우저로 붙는 것(교차 사이트 WebSocket)을 막습니다. 업그레이드 전에 거절해 연결이 열리지 않습니다.
        preValidation: async (request) => {
          if (!isAllowedOrigin(request.headers.origin, options.allowedOrigins)) {
            throw appErrorOf("AUTH_ROLE_FORBIDDEN");
          }
        },
      },
      (socket, request) => {
      const query = new URL(request.url, "http://localhost").searchParams;
      if (TOKEN_QUERY_NAMES.some((name) => query.has(name))) {
        // 주소에 토큰을 실으면 접속 기록·프록시 로그에 남습니다. 연결 자체를 받지 않습니다.
        socket.close(CLOSE.BAD_REQUEST, "TOKEN_IN_URL");
        return;
      }
      const handle = gateway.connect({
        send: (data) => socket.send(data),
        close: (code, reason) => socket.close(code, reason),
        get readyState() {
          return socket.readyState;
        },
      });
      socket.on("message", (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
        if (isBinary) {
          socket.close(CLOSE.BAD_REQUEST, "TEXT_ONLY");
          return;
        }
        void handle.receive(Array.isArray(data) ? Buffer.concat(data).toString("utf8") : Buffer.from(data as ArrayBuffer).toString("utf8"));
      });
      socket.on("close", () => handle.closed());
      socket.on("error", () => handle.closed());
      },
    );
  };
}
