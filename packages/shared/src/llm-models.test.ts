import { describe, expect, it } from "vitest";
import { loadConfig } from "./config/index.js";
import {
  alertRejectedAllowedModels,
  createLlmModelPicker,
  effectiveLlmModel,
  LLM_MODEL_ALIAS_PATTERN,
  readLlmModelEnv,
  type LlmModelEnv,
  type StoredLlmModel,
} from "./llm-models.js";
import { createLogger } from "./logger.js";
import { createMemoryDedupe, createOpsAlerter, FakeOpsAlertTransport, opsAlertPolicyFromConfig, type OpsAlertDedupe } from "./ops-alert/index.js";

// LLM 모델 별칭의 허용 목록·처음 값·대체 규칙 (명세 02 F-ADM-04, 01장 5, 06장 3-10, 부록 B 284·287·317번, 이슈 #417).

const policy = opsAlertPolicyFromConfig(loadConfig());

function alerts() {
  const lines: string[] = [];
  const logger = createLogger({ service: "worker", write: (line) => void lines.push(line) });
  const transport = new FakeOpsAlertTransport(logger);
  const keys: string[] = [];
  const memory = createMemoryDedupe();
  const dedupe: OpsAlertDedupe = {
    claim: (key) => {
      keys.push(key);
      return memory.claim(key);
    },
  };
  const sendOpsAlert = createOpsAlerter({ transport, dedupe, logger, policy, sleep: () => Promise.resolve() });
  return { lines, logger, transport, keys, sendOpsAlert };
}

/** `readStoredLlmModels`가 부르는 `db.select(...).from(...)`만 흉내 냅니다. */
function fakeDb(rows: StoredLlmModel[] | (() => never)) {
  return {
    select: () => ({ from: () => (typeof rows === "function" ? Promise.reject(new Error("db down")) : Promise.resolve(rows)) }),
  } as unknown as Parameters<typeof createLlmModelPicker>[0]["db"];
}

const env = (values: Record<string, string>): NodeJS.ProcessEnv => ({ LLM_PROVIDER: "litellm", LLM_BASE_URL: "http://llm.test", ...values });

describe("readLlmModelEnv: 허용 목록과 처음 값은 환경변수 (부록 B 284번)", () => {
  it("처음 값은 문서 추출·보고서가 LLM_MODEL, 챗봇이 LLM_CHAT_MODEL이고 허용 목록은 쉼표로 나눈 별칭이다", () => {
    const models = readLlmModelEnv(env({ LLM_MODEL: "report", LLM_CHAT_MODEL: "chat", LLM_ALLOWED_MODELS: " report, chat ,ollama,report" }))!;
    expect(models.defaults).toEqual({ DOCUMENT_EXTRACT: "report", DAILY_REPORT: "report", CHAT: "chat" });
    expect(models.allowedModels).toEqual(["report", "chat", "ollama"]);
    expect(models.rejectedCount).toBe(0);
    expect(models.rejectedFingerprint).toBeNull();
  });

  it("LLM_CHAT_MODEL이 비면 챗봇도 LLM_MODEL, 허용 목록이 비면 처음 값들만 고를 수 있다", () => {
    const models = readLlmModelEnv(env({ LLM_MODEL: "report", LLM_CHAT_MODEL: " ", LLM_ALLOWED_MODELS: "" }))!;
    expect(models.defaults.CHAT).toBe("report");
    expect(models.allowedModels).toEqual(["report"]);
    expect(readLlmModelEnv(env({ LLM_MODEL: "report", LLM_CHAT_MODEL: "chat" }))!.allowedModels).toEqual(["report", "chat"]);
  });

  it("LLM이 꺼져 처음 값이 없으면 null이고, 가짜 구현은 LLM_MODEL이 없으면 mock이다", () => {
    expect(readLlmModelEnv({})).toBeNull();
    expect(readLlmModelEnv({ LLM_PROVIDER: "litellm" })).toBeNull();
    expect(readLlmModelEnv({ LLM_PROVIDER: "mock" })!.defaults).toEqual({ DOCUMENT_EXTRACT: "mock", DAILY_REPORT: "mock", CHAT: "mock" });
  });

  it("글자 규칙(영문·숫자·:_.-, 47자)에 맞지 않는 별칭은 빼고 수와 지문만 남긴다 (부록 B 317번)", () => {
    const long = "a".repeat(48);
    const models = readLlmModelEnv(env({ LLM_MODEL: "report", LLM_ALLOWED_MODELS: `report,${long},나쁜별칭,ok:v1.2_x-y` }))!;
    expect(models.allowedModels).toEqual(["report", "ok:v1.2_x-y"]);
    expect(models.rejectedCount).toBe(2);
    expect(models.rejectedFingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(LLM_MODEL_ALIAS_PATTERN.test("a".repeat(47))).toBe(true);
    // 모두 잘못이면 처음 값들만
    expect(readLlmModelEnv(env({ LLM_MODEL: "report", LLM_ALLOWED_MODELS: "나쁜" }))!.allowedModels).toEqual(["report"]);
  });

  it("처음 값이 글자 규칙 밖이면 그대로 부르지만 고를 수 있는 목록에는 넣지 않고 같은 알림 대상으로 센다", () => {
    const models = readLlmModelEnv(env({ LLM_MODEL: "openai/gpt-4o", LLM_CHAT_MODEL: "chat" }))!;
    expect(models.defaults.DAILY_REPORT).toBe("openai/gpt-4o");
    expect(models.allowedModels).toEqual(["chat"]);
    expect(models.rejectedCount).toBe(1);
    expect(models.rejectedFingerprint).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("허용 목록의 잘못된 별칭: 서버는 멈추지 않고 운영 알림 한 번 (12/13 사용자 결정)", () => {
  it("같은 값으로 여러 번 켜져도(api·워커) 알림은 한 번이고, 알림·로그에 별칭을 싣지 않는다", async () => {
    const bad = `report,${"x".repeat(80)}`;
    const models = readLlmModelEnv(env({ LLM_MODEL: "report", LLM_ALLOWED_MODELS: bad }))!;
    const a = alerts();
    await alertRejectedAllowedModels(models, a);
    await alertRejectedAllowedModels(models, a);
    expect(a.transport.sent).toHaveLength(1);
    expect(a.keys[0]).toBe(`OPS_ALERT:CONFIG_INVALID:-:-:-:llm-allowed-models:${models.rejectedFingerprint}`);
    expect(a.transport.sent[0]).toContain("LLM 허용 목록");
    expect([...a.transport.sent, ...a.lines].join("\n")).not.toContain("x".repeat(80));
  });

  it("잘못된 별칭이 없으면 알리지 않는다", async () => {
    const a = alerts();
    await alertRejectedAllowedModels(readLlmModelEnv(env({ LLM_MODEL: "report", LLM_ALLOWED_MODELS: "report" }))!, a);
    expect(a.transport.sent).toHaveLength(0);
  });
});

describe("effectiveLlmModel: 지금 쓰는 별칭 (06장 3-10)", () => {
  const models: LlmModelEnv = { allowedModels: ["report", "chat", "ollama"], defaults: { DOCUMENT_EXTRACT: "report", DAILY_REPORT: "report", CHAT: "chat" }, rejectedCount: 0, rejectedFingerprint: null };
  const at = new Date("2026-12-18T01:00:00Z");

  it("저장된 값이 없으면 처음 값과 isDefault, 있으면 그 별칭과 바꾼 시각", () => {
    expect(effectiveLlmModel(models, "DAILY_REPORT", null)).toEqual({ task: "DAILY_REPORT", modelAlias: "report", defaultModel: "report", isDefault: true, updatedAt: null, fellBackFrom: null });
    expect(effectiveLlmModel(models, "DAILY_REPORT", { task: "DAILY_REPORT", modelAlias: "ollama", updatedAt: at })).toMatchObject({ modelAlias: "ollama", isDefault: false, updatedAt: at, fellBackFrom: null });
  });

  it("isDefault는 저장된 값이 없다는 뜻이라, 처음 값과 같은 별칭을 저장했으면 거짓이다", () => {
    expect(effectiveLlmModel(models, "DAILY_REPORT", { task: "DAILY_REPORT", modelAlias: "report", updatedAt: at })).toMatchObject({ modelAlias: "report", isDefault: false, updatedAt: at });
  });

  it("저장된 별칭이 허용 목록에서 빠졌으면 처음 값과 isDefault: true이고 빠진 별칭을 알려 준다", () => {
    const narrowed = { ...models, allowedModels: ["report", "chat"] };
    expect(effectiveLlmModel(narrowed, "DAILY_REPORT", { task: "DAILY_REPORT", modelAlias: "ollama", updatedAt: at })).toMatchObject({ modelAlias: "report", isDefault: true, updatedAt: null, fellBackFrom: "ollama" });
  });
});

describe("createLlmModelPicker: 작업을 시작할 때 부를 별칭 (02 F-ADM-04 3·4번)", () => {
  const models = readLlmModelEnv(env({ LLM_MODEL: "report", LLM_CHAT_MODEL: "chat", LLM_ALLOWED_MODELS: "report,chat" }))!;
  const at = new Date();

  it("저장된 별칭을 쓰고, 줄이 없는 작업은 처음 값을 쓴다", async () => {
    const a = alerts();
    const pick = createLlmModelPicker({ db: fakeDb([{ task: "DAILY_REPORT", modelAlias: "chat", updatedAt: at }]), models, sendOpsAlert: a.sendOpsAlert, logger: a.logger });
    expect(await pick("DAILY_REPORT")).toBe("chat");
    expect(await pick("DOCUMENT_EXTRACT")).toBe("report");
    expect(await pick("CHAT")).toBe("chat");
    expect(a.transport.sent).toHaveLength(0);
  });

  it("저장된 별칭이 허용 목록에 없으면 처음 값으로 부르고 LLM_MODEL_FALLBACK을 작업·별칭마다 한 번 보낸다 (부록 B 287·317번)", async () => {
    const a = alerts();
    const rows: StoredLlmModel[] = [
      { task: "DAILY_REPORT", modelAlias: "ollama", updatedAt: at },
      { task: "DOCUMENT_EXTRACT", modelAlias: "ollama", updatedAt: at },
    ];
    const pick = createLlmModelPicker({ db: fakeDb(rows), models, sendOpsAlert: a.sendOpsAlert, logger: a.logger });
    expect(await pick("DAILY_REPORT")).toBe("report");
    expect(await pick("DAILY_REPORT")).toBe("report");
    expect(await pick("DOCUMENT_EXTRACT")).toBe("report");
    expect(a.transport.sent).toHaveLength(2);
    expect(a.keys).toContain("OPS_ALERT:LLM_MODEL_FALLBACK:-:-:-:DAILY_REPORT:ollama");
    expect(a.keys).toContain("OPS_ALERT:LLM_MODEL_FALLBACK:-:-:-:DOCUMENT_EXTRACT:ollama");
  });

  it("DB를 읽지 못하면 처음 값으로 부르고 경고만 남긴다", async () => {
    const a = alerts();
    const pick = createLlmModelPicker({ db: fakeDb(() => { throw new Error(); }), models, sendOpsAlert: a.sendOpsAlert, logger: a.logger });
    expect(await pick("CHAT")).toBe("chat");
    expect(a.lines.join("\n")).toContain("처음 값으로 부름");
    expect(a.transport.sent).toHaveLength(0);
  });
});
