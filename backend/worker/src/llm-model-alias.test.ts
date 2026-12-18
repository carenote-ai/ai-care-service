import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger, createMemoryDedupe, createOpsAlerter, FakeOpsAlertTransport, loadConfig, opsAlertPolicyFromConfig } from "@ai-care/shared";
import { createLlmForWorker } from "./report-queue.js";

// 이슈 #417: 관리자가 작업마다 고른 LLM 모델 별칭을 워커가 작업을 시작할 때 읽어 요청의 `model`로 보내는지,
// 가짜 LLM 서버(OpenAI 형식)가 받은 요청 본문으로 확인합니다. 저장된 줄은 `llm_model_settings`를 흉내 낸 값이고, 실제 DB 쪽은 api의 `llm-models.db.test.ts`가 봅니다.

const config = loadConfig();
const logger = createLogger({ service: "test", write: () => undefined });
let server: Server;
let baseUrl: string;
const received: { model: string }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received.push(JSON.parse(body) as { model: string });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("워커가 작업마다 관리자가 고른 별칭으로 부름 (F-ADM-04 3번)", () => {
  it("DAILY_REPORT 별칭을 바꾸면 다음 보고서 작업부터 새 별칭을 model로 보내고, 허용 목록에서 빠지면 처음 값과 운영 알림 한 번", async () => {
    let rows: { task: string; modelAlias: string; updatedAt: Date }[] = [];
    const db = { select: () => ({ from: () => Promise.resolve(rows) }) } as never;
    const transport = new FakeOpsAlertTransport(logger);
    const sendOpsAlert = createOpsAlerter({ transport, dedupe: createMemoryDedupe(), logger, policy: opsAlertPolicyFromConfig(config), sleep: () => Promise.resolve() });
    const env = { LLM_PROVIDER: "litellm", LLM_BASE_URL: baseUrl, LLM_MODEL: "report", LLM_CHAT_MODEL: "chat", LLM_ALLOWED_MODELS: "report,chat,ollama" };
    const llm = createLlmForWorker(env, config, { db, sendOpsAlert, logger })!;
    const ask = (task: "DAILY_REPORT" | "INCIDENT_REPORT" | "DOCUMENT_EXTRACT") => llm.complete({ task, system: "s", user: "u" });

    await ask("DAILY_REPORT");
    rows = [{ task: "DAILY_REPORT", modelAlias: "ollama", updatedAt: new Date() }];
    const answered = await ask("DAILY_REPORT");
    await ask("INCIDENT_REPORT");
    await ask("DOCUMENT_EXTRACT");
    expect(received.map((r) => r.model)).toEqual(["report", "ollama", "ollama", "report"]);
    expect(answered.model).toBe("ollama");

    rows = [{ task: "DAILY_REPORT", modelAlias: "gone", updatedAt: new Date() }];
    received.length = 0;
    await ask("DAILY_REPORT");
    await ask("DAILY_REPORT");
    expect(received.map((r) => r.model)).toEqual(["report", "report"]);
    expect(transport.sent).toHaveLength(1);
  });

  it("허용 목록에 잘못된 별칭이 있어도 켜지고 그 별칭만 빠지며 운영 알림이 한 번 간다", async () => {
    const transport = new FakeOpsAlertTransport(logger);
    const sendOpsAlert = createOpsAlerter({ transport, dedupe: createMemoryDedupe(), logger, policy: opsAlertPolicyFromConfig(config), sleep: () => Promise.resolve() });
    const db = { select: () => ({ from: () => Promise.resolve([]) }) } as never;
    const env = { LLM_PROVIDER: "litellm", LLM_BASE_URL: baseUrl, LLM_MODEL: "report", LLM_ALLOWED_MODELS: `report,${"z".repeat(60)}` };
    expect(createLlmForWorker(env, config, { db, sendOpsAlert, logger })).not.toBeNull();
    expect(createLlmForWorker(env, config, { db, sendOpsAlert, logger })).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]).not.toContain("z".repeat(60));
  });
});
