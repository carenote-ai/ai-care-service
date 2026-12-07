import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

// 시험용 가짜 SQS. AWS SDK가 보내는 JSON 요청(`X-Amz-Target`)을 받아 기록만 합니다.
// 실제 SDK 클라이언트로 제한시간·재시도 없음·롱 폴링 값을 확인하려고 만든 것이고, 운영 코드는 쓰지 않습니다.

/** `ok`: 정상 응답 · `error`: 500 응답 · `hang`: 응답하지 않음 · `slow`: `latencyMs` 뒤에 정상 응답 */
export type FakeSqsMode = "ok" | "error" | "hang" | "slow";

export interface FakeSqsCall {
  action: string;
  input: Record<string, unknown>;
}

export interface FakeSqs {
  endpoint: string;
  mode: FakeSqsMode;
  latencyMs: number;
  calls: FakeSqsCall[];
  /** 받은 `SendMessage`의 메시지 본문 */
  sentBodies(): string[];
  /** 지금까지 받은 `SendMessage` 요청 수(오류 응답 포함) */
  sendCount(): number;
  close(): Promise<void>;
}

export async function startFakeSqs(): Promise<FakeSqs> {
  const sockets = new Set<import("node:net").Socket>();
  const state = { mode: "ok" as FakeSqsMode, latencyMs: 0 };
  const calls: FakeSqsCall[] = [];

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const action = String(req.headers["x-amz-target"] ?? "").split(".").pop() ?? "";
      let input: Record<string, unknown> = {};
      try {
        input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        // 본문이 JSON이 아니면 빈 입력으로 기록합니다.
      }
      calls.push({ action, input });

      const reply = (): void => {
        if (state.mode === "error") {
          res.writeHead(500, { "content-type": "application/x-amz-json-1.0" });
          res.end(JSON.stringify({ __type: "InternalFailure", message: "fake failure" }));
          return;
        }
        const body =
          action === "SendMessage"
            ? { MD5OfMessageBody: createHash("md5").update(String(input.MessageBody ?? "")).digest("hex"), MessageId: randomUUID() }
            : {};
        res.writeHead(200, { "content-type": "application/x-amz-json-1.0" });
        res.end(JSON.stringify(body));
      };

      if (state.mode === "hang") {
        return; // 응답하지 않습니다. 연결은 `close()`가 끊습니다.
      }
      if (state.mode === "slow") {
        setTimeout(reply, state.latencyMs);
        return;
      }
      reply();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    endpoint: `http://127.0.0.1:${port}`,
    get mode() {
      return state.mode;
    },
    set mode(value: FakeSqsMode) {
      state.mode = value;
    },
    get latencyMs() {
      return state.latencyMs;
    },
    set latencyMs(value: number) {
      state.latencyMs = value;
    },
    calls,
    sentBodies: () => calls.filter((c) => c.action === "SendMessage").map((c) => String(c.input.MessageBody)),
    sendCount: () => calls.filter((c) => c.action === "SendMessage").length,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) {
          socket.destroy();
        }
        server.close(() => resolve());
      }),
  };
}
