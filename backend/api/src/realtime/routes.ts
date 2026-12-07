import fastifyWebsocket from "@fastify/websocket";
import type { FastifyInstance } from "fastify";
import { CLOSE, type RealtimeGateway } from "./gateway.js";

// `wss://<도메인>/api/v1/realtime` (명세 06장 5). 접속 토큰은 주소가 아니라 첫 메시지 `AUTH`로만 받습니다.

/** 메시지 하나의 최대 크기. 관절 33개를 실은 `SKELETON_FRAME`은 2KB 안팎이라 넉넉히 둔 값입니다(명세에 값이 없음). */
const MAX_PAYLOAD_BYTES = 64 * 1024;
/** 토큰이 주소에 실려 오지 않게, 이런 이름의 검색어가 있으면 연결을 받지 않습니다. */
const TOKEN_QUERY_NAMES = ["token", "access_token", "accesstoken", "authorization", "jwt"];

export function realtimeRoutes(gateway: RealtimeGateway) {
  return async function register(app: FastifyInstance): Promise<void> {
    await app.register(fastifyWebsocket, { options: { maxPayload: MAX_PAYLOAD_BYTES } });
    // Redis 구독은 기다리지 않습니다. Redis가 꺼져 있어도 API(낙상 접수 P0)는 열려야 하고, 붙으면 그때부터 전달합니다.
    void gateway.start();
    app.addHook("onClose", async () => {
      await gateway.stop();
    });

    app.get("/realtime", { websocket: true, schema: { hide: true } }, (socket, request) => {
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
    });
  };
}
