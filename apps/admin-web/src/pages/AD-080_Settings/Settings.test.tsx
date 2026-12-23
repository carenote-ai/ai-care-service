// 이슈 #198 완료 조건을 화면 흐름으로 확인합니다(`AD-080` 설정값 조회).
// 가짜 경로는 `testing/fakeServer.ts`를 고치지 않고 `FakeServer.on`으로 등록합니다.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import type { DetectionSettingsResponse, FallSensitivityPreset, FallSensitivityResponse, LlmModelSettingsResponse } from "@ai-care/contracts";
import { App } from "../../App";
import { createServices } from "../../services";
import { SessionProvider } from "../../session/SessionProvider";
import { error, FakeServer, json, type FakeHandler } from "../../testing/fakeServer";

// 시험용 가상 값입니다(실제 설정 파일의 값이 아님).
const OPERATION: DetectionSettingsResponse = {
  profile: "operation",
  items: [
    { key: "alert.read_timeout_sec", value: 60 },
    { key: "alert.send_retry_delays_sec", value: [2, 5] },
    { key: "alert.escalation_hard_limit_sec", value: null },
    { key: "fall.hip_drop_ratio", value: 0.3 },
    { key: "report.daily_batch_time", value: "10:00" },
  ],
};

// 낙상 감지 민감도(#673) 시험용 값. 묶음 값은 명세 01장 5 표와 같은 모양의 가상 값입니다.
const presetValues = (hipDropRatio: number, requireLying: boolean, still: number) => ({
  fall: { hipDropWindowSec: 0.5, hipDropRatio, torsoChangeWindowSec: 1.0, torsoChangeDeg: 50, stillAfterLyingSec: still, requireLying },
  alert: { stillConfirmSec: still },
});
const sensitivity = (preset: FallSensitivityPreset): FallSensitivityResponse => ({
  preset,
  defaultPreset: "normal",
  isDefault: preset === "normal",
  presets: { sit: presetValues(0.2, false, 5), high: presetValues(0.2, true, 5), normal: presetValues(0.3, true, 30), low: presetValues(0.35, true, 60) },
  updatedBy: preset === "normal" ? null : "00000000-0000-4000-8000-0000000000aa",
  updatedAt: preset === "normal" ? null : "2026-12-15T10:00:00+09:00",
});

// LLM 모델 별칭(#417) 시험용 값. 06장 3-10의 로컬 예시와 같은 모양입니다.
const LLM_MODELS: LlmModelSettingsResponse = {
  allowedModels: ["report", "chat", "ollama"],
  tasks: [
    { task: "DOCUMENT_EXTRACT", modelAlias: "report", defaultModel: "report", isDefault: true, updatedAt: null },
    { task: "DAILY_REPORT", modelAlias: "ollama", defaultModel: "report", isDefault: false, updatedAt: "2026-12-12T10:00:00+09:00" },
    { task: "CHAT", modelAlias: "chat", defaultModel: "chat", isDefault: true, updatedAt: null },
  ],
};

const DEMO: DetectionSettingsResponse = { profile: "demo", items: [{ key: "alert.read_timeout_sec", value: 15 }] };

const ok = (data: unknown): Response => json(200, { data, meta: { traceId: "t" } });

function open(handler: FakeHandler, path = "/settings", fallSensitivity: FakeHandler = () => ok(sensitivity("normal")), llmModels: FakeHandler = () => ok(LLM_MODELS)) {
  const server = new FakeServer();
  server.signInFromOtherApp("TEST-A01");
  server.on("GET", "/settings/detection", handler);
  server.on("GET", "/settings/fall-sensitivity", fallSensitivity);
  server.on("GET", "/settings/llm-models", llmModels);
  render(
    <MemoryRouter initialEntries={[path]}>
      <SessionProvider services={createServices(server.fetch, "/api/v1")}>
        <App />
      </SessionProvider>
    </MemoryRouter>,
  );
  return server;
}

const settingsCalls = (server: FakeServer) => server.requests.filter((r) => r.path === "/settings/detection");
// 줄 이름은 "한글 이름 + 설정 파일의 키"입니다. 키로 줄을 찾습니다.
const endsWithKey = (key: string) => (name: string) => name.split(" ").at(-1) === key;
const rowOf = (key: string) => screen.getByRole("rowheader", { name: endsWithKey(key) }).closest("tr")!;
const sensitivityCard = () => screen.getByRole("heading", { name: "낙상 감지 민감도" }).closest("section, div") as HTMLElement;
const llmCard = () => screen.getByRole("heading", { name: "LLM 모델" }).closest("section, div") as HTMLElement;

afterEach(cleanup);

describe("AD-080 설정값 조회", () => {
  it("메뉴 '설정'으로 열리고, 현재 프로필과 서버가 준 값을 그대로 보인다 (완료 조건 1)", async () => {
    const server = open(() => ok(OPERATION), "/");
    const nav = await screen.findByRole("navigation", { name: "관리자 메뉴" });
    const link = within(nav).getByRole("link", { name: "설정" });
    expect(link.getAttribute("href")).toBe("/settings");
    fireEvent.click(link);
    expect(await screen.findByRole("heading", { name: "설정값 조회", level: 1 })).toBeTruthy();
    expect(await screen.findByText("운영")).toBeTruthy();
    expect(screen.getByText("설정 파일의 profile 값: operation")).toBeTruthy();
    // 키는 설정 파일의 이름 그대로, 값도 그대로입니다.
    expect(within(rowOf("alert.read_timeout_sec")).getByText("60")).toBeTruthy();
    expect(within(rowOf("alert.send_retry_delays_sec")).getByText("2, 5")).toBeTruthy();
    expect(within(rowOf("alert.escalation_hard_limit_sec")).getByText("비어 있음")).toBeTruthy();
    expect(within(rowOf("fall.hip_drop_ratio")).getByText("0.3")).toBeTruthy();
    expect(within(rowOf("report.daily_batch_time")).getByText("10:00")).toBeTruthy();
    // 키마다 한글 이름과 단위를 함께 보입니다. 비어 있는 값에는 단위를 붙이지 않습니다.
    expect(within(rowOf("alert.read_timeout_sec")).getByText("담당자가 알림을 확인하기를 기다리는 시간")).toBeTruthy();
    expect(within(rowOf("alert.read_timeout_sec")).getByText("초")).toBeTruthy();
    expect(within(rowOf("alert.escalation_hard_limit_sec")).queryByText("초")).toBeNull();
    // 서버가 준 줄 수만큼만 보입니다.
    expect(screen.getAllByRole("rowheader")).toHaveLength(OPERATION.items.length);
    // 구역별 표
    expect(screen.getByRole("table", { name: "알림 단계와 119 설정값" })).toBeTruthy();
    expect(screen.getByRole("table", { name: "낙상 감지 설정값" })).toBeTruthy();
    expect(screen.getByRole("table", { name: "보고서 설정값" })).toBeTruthy();
    const calls = settingsCalls(server);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
  });

  it("시연 프로필이면 '시연'으로 보인다", async () => {
    open(() => ok(DEMO));
    expect(await screen.findByText("시연")).toBeTruthy();
    expect(within(rowOf("alert.read_timeout_sec")).getByText("15")).toBeTruthy();
    expect(screen.queryByText("운영")).toBeNull();
  });

  it("읽기 전용이다: 입력칸·저장 버튼이 없고 GET만 부른다 (완료 조건 2)", async () => {
    const server = open(() => ok(OPERATION));
    await screen.findByRole("rowheader", { name: endsWithKey("alert.read_timeout_sec") });
    expect(screen.getByText(/읽기 전용입니다/)).toBeTruthy();
    // 설정값 표 안만 봅니다. 같은 화면에 다른 기능의 입력이 생겨도(#417) 이 시험은 그대로입니다.
    const tables = screen.getAllByRole("table");
    expect(tables.length).toBeGreaterThan(0);
    for (const settingsTable of tables) {
      for (const role of ["textbox", "spinbutton", "combobox", "checkbox", "switch", "button", "link"]) {
        expect(within(settingsTable).queryAllByRole(role), role).toHaveLength(0);
      }
      expect(settingsTable.querySelectorAll("input, select, textarea, [contenteditable]")).toHaveLength(0);
    }
    // 바꿀 수 있는 것은 "LLM 모델" 구역(#417)과 "낙상 감지 민감도" 구역(#673)의 저장뿐입니다. 그 밖에는 저장·수정 버튼이 없습니다.
    await screen.findByRole("heading", { name: "낙상 감지 민감도" });
    await screen.findByRole("combobox", { name: "문서 추출 모델" });
    const saveButtons = screen.queryAllByRole("button", { name: /저장|수정|변경|적용/ });
    expect(saveButtons.every((button) => sensitivityCard().contains(button) || llmCard().contains(button))).toBe(true);
    const main = screen.getByRole("main");
    fireEvent.click(within(main).getByRole("button", { name: "새로 고침" }));
    await waitFor(() => expect(settingsCalls(server)).toHaveLength(2));
    expect(settingsCalls(server).every((r) => r.method === "GET" && r.body === undefined)).toBe(true);
  });

  it("서버가 칸을 더 보내도(비밀값처럼 보이는 칸 포함) 화면에 그리지 않는다", async () => {
    open(() =>
      ok({
        profile: "operation",
        items: [{ key: "alert.read_timeout_sec", value: 60, note: "leak-marker-item" }],
        env: { SOME_SECRET: "leak-marker-env" },
      }),
    );
    await screen.findByRole("rowheader", { name: endsWithKey("alert.read_timeout_sec") });
    expect(document.body.textContent).not.toContain("leak-marker");
  });

  it("한글 이름이 없는 새 키도 키 이름과 값은 보인다", async () => {
    open(() => ok({ profile: "operation", items: [{ key: "newsection.new_key", value: 7 }] }));
    const row = (await screen.findByRole("rowheader", { name: "newsection.new_key" })).closest("tr")!;
    expect(within(row).getByText("7")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "newsection" })).toBeTruthy();
  });

  it("관리자가 아니어서 403이면 권한 안내를 보이고 값은 보이지 않는다 (완료 조건 4)", async () => {
    open(() => error(403, "AUTH_ROLE_FORBIDDEN", "권한이 없습니다."));
    expect(await screen.findByText("관리자 권한이 바뀌었을 수 있습니다.")).toBeTruthy();
    expect(screen.queryAllByRole("rowheader")).toHaveLength(0);
  });

  it("불러오지 못하면 오류와 다시 시도가 보이고, 다시 시도하면 값을 보인다", async () => {
    let fail = true;
    open(() => (fail ? error(500, "INTERNAL_ERROR", "서버 오류") : ok(OPERATION)));
    expect(await screen.findByText("설정값을 불러오지 못했습니다.")).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
    expect(await screen.findByRole("rowheader", { name: endsWithKey("alert.read_timeout_sec") })).toBeTruthy();
  });

  it("응답 형식이 계약과 다르면(모르는 프로필) 값 대신 오류를 보인다", async () => {
    open(() => ok({ profile: "staging", items: [] }));
    expect(await screen.findByText("설정값을 불러오지 못했습니다.")).toBeTruthy();
  });
});

describe("AD-080 낙상 감지 민감도 (이슈 673)", () => {
  const sensitivityCalls = (server: FakeServer) => server.requests.filter((r) => r.path === "/settings/fall-sensitivity");
  const pollMin = (min: number): DetectionSettingsResponse => ({ profile: "demo", items: [{ key: "device.config_poll_min", value: min }, { key: "fall.hip_drop_ratio", value: 0.3 }] });

  it("셀렉트 박스의 선택지는 '시연(앉아도 감지) / 높음 / 보통 / 낮음'이고 내부 값은 sit·high·normal·low, 지금 묶음이 골라져 있다", async () => {
    open(() => ok(pollMin(5)));
    const select = (await screen.findByRole("combobox", { name: "낙상 감지 민감도" })) as HTMLSelectElement;
    const options = within(select).getAllByRole("option") as HTMLOptionElement[];
    expect(options.map((o) => o.textContent)).toEqual(["시연(앉아도 감지)", "높음", "보통", "낮음"]);
    expect(options.map((o) => o.value)).toEqual(["sit", "high", "normal", "low"]);
    expect(select.value).toBe("normal");
    expect(within(sensitivityCard()).getByText("처음 값")).toBeTruthy();
    // 한 줄 설명(12/15 사용자 결정 '가')
    for (const text of ["시연(앉아도 감지): 앉기만 해도 낙상으로 감지. 시연 전용", "높음: 시연용. 119(모의)까지 체인을 끝까지 보여 줌", "보통: 기본값", "낮음: 확실한 낙상만 감지"]) {
      expect(screen.getByText(text)).toBeTruthy();
    }
    // 키별 입력칸은 없습니다(이슈 "하지 말 것").
    const card = screen.getByRole("heading", { name: "낙상 감지 민감도" }).closest("section, div")!;
    expect(within(card as HTMLElement).queryAllByRole("spinbutton")).toHaveLength(0);
    expect(within(card as HTMLElement).queryAllByRole("textbox")).toHaveLength(0);
  });

  it("고르고 저장하면 묶음 이름만 PUT으로 보내고, 적용 안내(최대 N분)를 보이고, 설정값 표를 다시 불러온다", async () => {
    let saved: FallSensitivityPreset = "normal";
    const server = open(() => ok(pollMin(5)), "/settings", () => ok(sensitivity(saved)));
    server.on("PUT", "/settings/fall-sensitivity", ({ body }) => {
      saved = (body as { preset: FallSensitivityPreset }).preset;
      return ok(sensitivity(saved));
    });
    const select = (await screen.findByRole("combobox", { name: "낙상 감지 민감도" })) as HTMLSelectElement;
    await screen.findByRole("rowheader", { name: endsWithKey("device.config_poll_min") });
    const detectionBefore = settingsCalls(server).length;
    fireEvent.change(select, { target: { value: "sit" } });
    // 고른 선택지의 설명이 선택 상자 아래에 보입니다.
    expect(screen.getAllByText("앉기만 해도 낙상으로 감지. 시연 전용").length).toBeGreaterThan(0);
    fireEvent.click(within(sensitivityCard()).getByRole("button", { name: "저장" }));
    expect(await screen.findByText("감지 기기는 다음 설정 받기(최대 5분) 뒤부터 적용됩니다")).toBeTruthy();
    const puts = sensitivityCalls(server).filter((r) => r.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0]!.body).toEqual({ preset: "sit" });
    await waitFor(() => expect(settingsCalls(server).length).toBe(detectionBefore + 1));
    expect(select.value).toBe("sit");
    expect(within(sensitivityCard()).queryByText("처음 값")).toBeNull();
  });

  it("저장에 실패하면 오류를 보이고 적용 안내는 보이지 않는다", async () => {
    const server = open(() => ok(pollMin(5)));
    server.on("PUT", "/settings/fall-sensitivity", () => error(400, "FALL_SENSITIVITY_NOT_ALLOWED", "고를 수 없는 낙상 감지 민감도입니다."));
    const select = await screen.findByRole("combobox", { name: "낙상 감지 민감도" });
    fireEvent.change(select, { target: { value: "high" } });
    fireEvent.click(within(sensitivityCard()).getByRole("button", { name: "저장" }));
    expect(await screen.findByText("저장하지 못했습니다. 다시 시도해 주세요.")).toBeTruthy();
    expect(screen.queryByText(/뒤부터 적용됩니다/)).toBeNull();
  });

  it("민감도를 불러오지 못하면 그 구역에만 오류를 보이고 설정값 표는 그대로 보인다", async () => {
    open(() => ok(OPERATION), "/settings", () => error(500, "INTERNAL_ERROR", "서버 오류"));
    expect(await screen.findByText("낙상 감지 민감도를 불러오지 못했습니다.")).toBeTruthy();
    expect(await screen.findByRole("rowheader", { name: endsWithKey("alert.read_timeout_sec") })).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "낙상 감지 민감도" })).toBeNull();
  });
});

describe("AD-080 LLM 모델 (이슈 417)", () => {
  const llmCalls = (server: FakeServer) => server.requests.filter((r) => r.path.startsWith("/settings/llm-models"));
  const taskSection = (label: string) => within(llmCard()).getByRole("region", { name: label });

  it("낙상 감지 민감도 구역 위에 작업 세 줄(문서 추출·보고서 생성·보고서 챗봇)이 지금 별칭과 처음 값 표시, 허용 목록의 선택지로 보인다", async () => {
    open(() => ok(OPERATION));
    const select = (await screen.findByRole("combobox", { name: "보고서 생성 모델" })) as HTMLSelectElement;
    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(headings.indexOf("LLM 모델")).toBeLessThan(headings.indexOf("낙상 감지 민감도"));
    expect(within(llmCard()).getAllByRole("region").map((r) => r.getAttribute("aria-label"))).toEqual(["문서 추출", "보고서 생성", "보고서 챗봇"]);
    const options = within(select).getAllByRole("option") as HTMLOptionElement[];
    expect(options.map((o) => o.value)).toEqual(["", "chat", "ollama"]);
    expect(options.map((o) => o.textContent)).toEqual(["report (처음 값)", "chat", "ollama"]);
    expect(select.value).toBe("ollama");
    expect(within(taskSection("보고서 생성")).queryByText("처음 값")).toBeNull();
    expect(within(taskSection("문서 추출")).getByText("처음 값")).toBeTruthy();
    expect(within(taskSection("보고서 챗봇")).getByText("chat", { selector: "span, strong, em, b" })).toBeTruthy();
  });

  it("고르고 저장하면 그 작업의 별칭만 PUT으로 보내고 '다음 작업부터 적용됩니다'를 보인다", async () => {
    const server = open(() => ok(OPERATION));
    server.on("PUT", "/settings/llm-models/DOCUMENT_EXTRACT", ({ body }) =>
      ok({ task: "DOCUMENT_EXTRACT", modelAlias: (body as { modelAlias: string }).modelAlias, defaultModel: "report", isDefault: false, updatedAt: "2026-12-18T10:00:00+09:00" }),
    );
    const select = (await screen.findByRole("combobox", { name: "문서 추출 모델" })) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "ollama" } });
    fireEvent.click(within(taskSection("문서 추출")).getByRole("button", { name: "저장" }));
    expect(await within(taskSection("문서 추출")).findByText("다음 작업부터 적용됩니다. 이미 만든 결과는 바뀌지 않습니다.")).toBeTruthy();
    const puts = llmCalls(server).filter((r) => r.method === "PUT");
    expect(puts.map((r) => [r.path, r.body])).toEqual([["/settings/llm-models/DOCUMENT_EXTRACT", { modelAlias: "ollama" }]]);
    expect(select.value).toBe("ollama");
    expect(within(taskSection("문서 추출")).queryByText("처음 값")).toBeNull();
  });

  it("처음 값을 고르면 별칭이 아니라 null로 보내 저장된 줄을 지운다(처음 값이 허용 목록에 있어도)", async () => {
    const server = open(() => ok(OPERATION));
    server.on("PUT", "/settings/llm-models/DAILY_REPORT", () => ok({ task: "DAILY_REPORT", modelAlias: "report", defaultModel: "report", isDefault: true, updatedAt: null }));
    const select = (await screen.findByRole("combobox", { name: "보고서 생성 모델" })) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "" } });
    fireEvent.click(within(taskSection("보고서 생성")).getByRole("button", { name: "저장" }));
    expect(await within(taskSection("보고서 생성")).findByText(/다음 작업부터 적용됩니다/)).toBeTruthy();
    expect(llmCalls(server).filter((r) => r.method === "PUT")[0]!.body).toEqual({ modelAlias: null });
    expect(within(taskSection("보고서 생성")).getByText("처음 값")).toBeTruthy();
  });

  it("처음 값이 허용 목록에 없으면 '처음 값' 선택지가 있고, 고르면 null로 보낸다", async () => {
    const server = open(() => ok(OPERATION), "/settings", () => ok(sensitivity("normal")), () =>
      ok({ allowedModels: ["ollama"], tasks: [{ task: "CHAT", modelAlias: "ollama", defaultModel: "chat", isDefault: false, updatedAt: "2026-12-12T10:00:00+09:00" }] }),
    );
    server.on("PUT", "/settings/llm-models/CHAT", () => ok({ task: "CHAT", modelAlias: "chat", defaultModel: "chat", isDefault: true, updatedAt: null }));
    const select = (await screen.findByRole("combobox", { name: "보고서 챗봇 모델" })) as HTMLSelectElement;
    expect((within(select).getAllByRole("option") as HTMLOptionElement[]).map((o) => o.textContent)).toEqual(["chat (처음 값)", "ollama"]);
    fireEvent.change(select, { target: { value: "" } });
    fireEvent.click(within(taskSection("보고서 챗봇")).getByRole("button", { name: "저장" }));
    expect(await within(taskSection("보고서 챗봇")).findByText(/다음 작업부터 적용됩니다/)).toBeTruthy();
    expect(llmCalls(server).filter((r) => r.method === "PUT")[0]!.body).toEqual({ modelAlias: null });
    expect(within(taskSection("보고서 챗봇")).getByText("처음 값")).toBeTruthy();
  });

  it("저장이 거부되면(LLM_MODEL_NOT_ALLOWED) 오류를 보이고 적용 안내는 보이지 않는다", async () => {
    const server = open(() => ok(OPERATION));
    server.on("PUT", "/settings/llm-models/DAILY_REPORT", () => error(400, "LLM_MODEL_NOT_ALLOWED", "고를 수 없는 LLM 모델입니다."));
    const select = await screen.findByRole("combobox", { name: "보고서 생성 모델" });
    fireEvent.change(select, { target: { value: "chat" } });
    fireEvent.click(within(taskSection("보고서 생성")).getByRole("button", { name: "저장" }));
    expect(await screen.findByText("저장하지 못했습니다. 허용된 모델인지 확인하고 다시 시도해 주세요.")).toBeTruthy();
    expect(screen.queryByText(/다음 작업부터 적용됩니다/)).toBeNull();
  });

  it("서버가 칸을 더 보내도(주소·키처럼 보이는 칸) 그리지 않고, 불러오지 못하면 그 구역에만 오류를 보인다", async () => {
    open(() => ok(OPERATION), "/settings", () => ok(sensitivity("normal")), () =>
      ok({ ...LLM_MODELS, baseUrl: "leak-marker-url", tasks: LLM_MODELS.tasks.map((t) => ({ ...t, apiKey: "leak-marker-key" })) }),
    );
    await screen.findByRole("combobox", { name: "문서 추출 모델" });
    expect(document.body.textContent).not.toContain("leak-marker");
    cleanup();
    open(() => ok(OPERATION), "/settings", () => ok(sensitivity("normal")), () => error(500, "INTERNAL_ERROR", "서버 오류"));
    expect(await screen.findByText("LLM 모델 설정을 불러오지 못했습니다.")).toBeTruthy();
    expect(await screen.findByRole("combobox", { name: "낙상 감지 민감도" })).toBeTruthy();
  });
});
