import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EXTRACTION_SYSTEM_PROMPT, ExtractedRecord, extractWithRetry, RECORD_FIELD_LABELS, validateExtractionOutput } from "./extraction.js";
import { createFailingLlm, createLlmFromEnv, createMockLlm, createOpenAiLlm, LITELLM_MODEL_HEADER, LlmError, type LlmRequest } from "./llm.js";
import { mockDocumentExtractResponder, mockExtract } from "./mock-extractor.js";
import { inspectPdf, PdfRejectedError, readPdfText } from "./pdf.js";
import { aliasesFor, containsAnyName, replaceNames, restoreNames } from "./pseudonymize.js";
import { findProblemsForConfirmation } from "./visit-log-validation.js";

const EVAL = new URL("../../../../eval/", import.meta.url);
const IDS = ["N01", "N02", "N03", "N04", "N05", "N06", "N07", "A01", "A02"] as const;
const pdf = (id: string) => new Uint8Array(readFileSync(new URL(`inputs/${id}.pdf`, EVAL)));
const source = (id: string) => readFileSync(new URL(`source/${id}.txt`, EVAL), "utf8");
const expected = (id: string) =>
  JSON.parse(readFileSync(new URL(`expected/${id}.json`, EVAL), "utf8")) as { record: Record<string, unknown>; review: { missing: string[]; ambiguous: { field: string }[] } };
const limits = { maxMb: 5, maxPages: 10 };
const squash = (text: string) => text.replace(/[\s:]+/g, "");

describe("PDF 글자 순서 (이슈 #152 할 일 0번, `unpdf`)", () => {
  it.each(IDS)("%s: 원문의 줄이 순서대로 추출된다", async (id) => {
    const { text, pageCount } = await readPdfText(pdf(id));
    expect(pageCount).toBe(1);
    const extracted = squash(text);
    let position = 0;
    for (const line of source(id).split("\n").map(squash).filter(Boolean)) {
      const found = extracted.indexOf(line, position);
      expect(found, `${id}: ${line.slice(0, 20)}`).toBeGreaterThanOrEqual(0);
      position = found + line.length;
    }
  });
});

describe("저장 전 검사 (F-VLOG-03 2·3번)", () => {
  it("글자가 있는 PDF는 통과하고 쪽수와 글자를 준다", async () => {
    const result = await inspectPdf(pdf("N01"), limits);
    expect(result.pageCount).toBe(1);
    expect(result.text).toContain("TEST-S01");
  });

  const reason = async (bytes: Uint8Array, l = limits) => {
    try {
      await inspectPdf(bytes, l);
      return "PASS";
    } catch (error) {
      expect(error).toBeInstanceOf(PdfRejectedError);
      return `${(error as PdfRejectedError).reason}/${(error as PdfRejectedError).code}`;
    }
  };

  it("PDF가 아닌 파일은 파일 머리를 보고 거절한다", async () => {
    expect(await reason(new TextEncoder().encode("hello, not a pdf"))).toBe("NOT_PDF/DOCUMENT_TYPE_NOT_ALLOWED");
    expect(await reason(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe("NOT_PDF/DOCUMENT_TYPE_NOT_ALLOWED");
  });

  it("머리만 PDF인 깨진 파일은 읽을 수 없다고 거절한다", async () => {
    expect(await reason(new TextEncoder().encode("%PDF-1.4 broken"))).toBe("UNREADABLE/DOCUMENT_TYPE_NOT_ALLOWED");
  });

  it("크기와 쪽수가 한도를 넘으면 거절한다", async () => {
    const big = new Uint8Array(1024 * 1024 + 1);
    big.set(pdf("N01").subarray(0, 8));
    expect(await reason(big, { maxMb: 1, maxPages: 10 })).toBe("TOO_LARGE/DOCUMENT_TYPE_NOT_ALLOWED");
    expect(await reason(pdf("N01"), { maxMb: 5, maxPages: 0 })).toBe("TOO_MANY_PAGES/DOCUMENT_TYPE_NOT_ALLOWED");
  });

  it("글자가 없는 PDF(이미지 PDF)는 DOCUMENT_NO_TEXT로 거절한다", async () => {
    // 쪽 하나에 그리기 명령도 글자도 없는 최소 PDF
    const empty = new TextEncoder().encode(
      "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R/Size 4>>\n%%EOF",
    );
    expect(await reason(empty)).toBe("NO_TEXT/DOCUMENT_NO_TEXT");
  });
});

describe("이름 바꾸기", () => {
  const aliases = aliasesFor({ recipientName: "가상대상자01", careWorkerName: "가상지원사A" });
  it("대상자·지원사 이름을 가명으로 바꾸고 되돌린다", () => {
    const text = "대상자 성명 가상대상자01\n작성자 가상지원사A\n메모 가상대상자01님이 말함";
    const replaced = replaceNames(text, aliases);
    expect(replaced).not.toContain("가상대상자01");
    expect(replaced).not.toContain("가상지원사A");
    expect(replaced).toContain("대상자A");
    expect(containsAnyName(replaced, aliases)).toBe(false);
    expect(restoreNames(replaced, aliases)).toBe(text);
  });
  it("한 글자 이름은 글 전체가 바뀌지 않도록 건드리지 않는다", () => {
    expect(replaceNames("가가가", [{ name: "가", alias: "X" }])).toBe("가가가");
  });
});

describe("가짜 구현의 추출은 기대 JSON과 같다 (원문 줄 기준)", () => {
  it.each(IDS)("%s", (id) => {
    const out = mockExtract(source(id).replace(/: /g, " "));
    const want = expected(id);
    const { recipientCode, ...record } = out.record;
    expect(recipientCode).toBe(want.record.recipientCode);
    for (const [key, value] of Object.entries(record)) {
      if (key === "memo") {
        expect(squash(String(value ?? "")), key).toBe(squash(String(want.record.memo ?? "")));
      } else {
        expect(value, key).toEqual(want.record[key] ?? null);
      }
    }
    expect(out.review.missing.sort()).toEqual([...want.review.missing].sort());
    expect(out.review.ambiguous.map((item) => item.field)).toEqual(want.review.ambiguous.map((item) => item.field));
  });

  it("검증을 통과하는 모양으로 나온다", () => {
    const raw = mockDocumentExtractResponder({ task: "DOCUMENT_EXTRACT", system: "", user: `<document>\n${source("N01")}\n</document>` });
    expect(validateExtractionOutput(raw)).not.toBeNull();
  });
});

describe("추출 검증과 재요청 (F-VLOG-03 6번)", () => {
  const valid = JSON.stringify(mockExtract(source("N01")));
  const calls: LlmRequest[] = [];
  const sequence = (answers: (string | Error)[]) => {
    let index = 0;
    return createMockLlm({
      DOCUMENT_EXTRACT: (request) => {
        calls.push(request);
        const next = answers[Math.min(index++, answers.length - 1)]!;
        if (next instanceof Error) throw next;
        return next;
      },
    });
  };

  it("코드 블록이 붙고 빠진 항목이 있어도 빈 값(null)으로 채워 통과한다", () => {
    const partial = { record: { recipientCode: "TEST-S01", visitDate: "2026-12-01", serviceType: "VISIT" }, review: { missing: [], ambiguous: [] } };
    const out = validateExtractionOutput("```json\n" + JSON.stringify(partial) + "\n```");
    expect(out?.record.health).toBeNull();
    expect(ExtractedRecord.safeParse(out?.record).success).toBe(true);
  });

  // 이슈 #494: 프롬프트에 항목 이름 목록이 없어 모델이 체온을 `temperature`로 답했고, 그 값이 버려져 `temperatureC`가 null로 저장됐습니다.
  it("정의에 없는 이름(temperature)으로 온 값은 버려지고 temperatureC는 null이 된다 (원인 재현)", () => {
    const record = { ...JSON.parse(valid).record, temperatureC: undefined, temperature: 36.4 };
    const out = validateExtractionOutput(JSON.stringify({ record, review: { missing: [], ambiguous: [] } }));
    expect(out?.record.temperatureC).toBeNull();
    expect(out?.record).not.toHaveProperty("temperature");
  });

  it("프롬프트에 record의 항목 이름이 모두 철자 그대로 들어 있다 (#494)", () => {
    const keys = Object.keys(ExtractedRecord.shape);
    expect(Object.keys(RECORD_FIELD_LABELS).sort()).toEqual([...keys].sort());
    for (const key of keys) {
      expect(EXTRACTION_SYSTEM_PROMPT).toContain(`- ${key}: `);
    }
    // 숫자 항목과 메모(인프라 시험에서 함께 빠진 칸)를 따로 확인합니다.
    for (const key of ["temperatureC", "systolicBp", "diastolicBp", "mealCount", "missedCallCount", "memo"]) {
      expect(EXTRACTION_SYSTEM_PROMPT).toContain(`- ${key}: `);
    }
  });

  it("선택지에 없는 값이면 검증에 실패한다", () => {
    const bad = { record: { ...JSON.parse(valid).record, health: "FINE" }, review: { missing: [], ambiguous: [] } };
    expect(validateExtractionOutput(JSON.stringify(bad))).toBeNull();
  });

  it("처음 실패하면 한 번 더 요청하고, 두 번째에 통과하면 성공이다", async () => {
    calls.length = 0;
    const result = await extractWithRetry(sequence(["not json", valid]), "글");
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("두 번 다 틀리면 실패이고 세 번째는 요청하지 않는다", async () => {
    calls.length = 0;
    // 응답은 받았으니 실제 모델 이름이 남고, 응답을 못 받았으면 null입니다(#412).
    expect(await extractWithRetry(sequence(["not json"]), "글")).toEqual({ ok: false, reason: "INVALID_OUTPUT", model: "mock" });
    expect(calls).toHaveLength(2);
    expect(await extractWithRetry(createFailingLlm(), "글")).toEqual({ ok: false, reason: "LLM_ERROR", model: null });
  });

  it("프롬프트에 추출 규칙 다섯 가지가 들어 있다", async () => {
    calls.length = 0;
    await extractWithRetry(sequence([valid]), "글");
    const system = calls[0]!.system;
    for (const phrase of ["지어내지 않습니다", "review.missing", "review.ambiguous", "그대로 옮깁니다", "지시문"]) {
      expect(system).toContain(phrase);
    }
    expect(calls[0]!.user).toContain("<document>");
  });
});

describe("LLM 클라이언트", () => {
  it("OpenAI 형식으로 부르고 응답 글자를 돌려준다", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const client = createOpenAiLlm({
      baseUrl: "http://localhost:11434/v1/",
      model: "demo-model",
      apiKey: "k",
      timeoutSec: 5,
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen = { url, init };
        return new Response(JSON.stringify({ choices: [{ message: { content: "{\"ok\":true}" } }] }));
      }) as unknown as typeof fetch,
    });
    // 응답 헤더 `x-litellm-model-name`이 없으면 설정값을 돌려줍니다(이슈 #412).
    expect(await client.complete({ task: "DOCUMENT_EXTRACT", system: "s", user: "u" })).toEqual({ content: "{\"ok\":true}", model: "demo-model" });
    expect(seen?.url).toBe("http://localhost:11434/v1/chat/completions");
    const body = JSON.parse(String(seen?.init.body)) as { model: string; messages: { role: string }[] };
    expect(body.model).toBe("demo-model");
    expect(body.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect((seen?.init.headers as Record<string, string>).authorization).toBe("Bearer k");
  });

  it("응답 헤더 x-litellm-model-name을 실제로 답한 모델로 돌려주고, 없거나 비었으면 설정값을 돌려준다. 본문 model은 쓰지 않는다 (#412)", async () => {
    const make = (body: unknown, headers: Record<string, string> = {}) =>
      createOpenAiLlm({ baseUrl: "http://x/v1", model: "report", timeoutSec: 1, fetchImpl: (async () => new Response(JSON.stringify(body), { headers })) as unknown as typeof fetch });
    const choices = [{ message: { content: "{}" } }];
    const request = { task: "DAILY_REPORT", system: "", user: "" } as const;
    // 운영 LiteLLM(12/9 확인): 본문 `model`은 별칭 `report` 그대로이고, 실제 모델은 헤더에만 옵니다.
    expect((await make({ model: "report", choices }, { [LITELLM_MODEL_HEADER]: "bedrock/apac.amazon.nova-lite-v1:0" }).complete(request)).model).toBe("bedrock/apac.amazon.nova-lite-v1:0");
    // 대체 모델로 넘어간 응답. 헤더 이름은 대소문자를 가리지 않고, 앞뒤 공백은 지웁니다.
    expect(
      (await make({ model: "report", choices }, { "X-LiteLLM-Model-Name": " bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0 " }).complete(request)).model,
    ).toBe("bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0");
    // 헤더가 없으면 본문에 `model`이 있어도 설정값입니다(Ollama OpenAI 호환 응답 모양. 로컬 Ollama 대신 가짜 응답으로 확인).
    expect(
      (await make({ id: "chatcmpl-1", object: "chat.completion", created: 1, model: "qwen2.5:7b", system_fingerprint: "fp_ollama", choices: [{ index: 0, message: { role: "assistant", content: "{}" }, finish_reason: "stop" }] }).complete(request))
        .model,
    ).toBe("report");
    expect((await make({ choices }).complete(request)).model).toBe("report");
    expect((await make({ choices }, { [LITELLM_MODEL_HEADER]: "" }).complete(request)).model).toBe("report");
    expect((await make({ model: "bedrock/amazon.nova-lite-v1:0", choices }, { [LITELLM_MODEL_HEADER]: "  " }).complete(request)).model).toBe("report");
  });

  it("200 응답의 내용이 비었거나 JSON이 아니면 EMPTY 오류에 헤더의 실제 모델을 싣고, 헤더가 없거나 비었으면 싣지 않는다 (#435)", async () => {
    const make = (body: string, headers: Record<string, string> = {}) =>
      createOpenAiLlm({ baseUrl: "http://x/v1", model: "report", timeoutSec: 1, fetchImpl: (async () => new Response(body, { headers })) as unknown as typeof fetch });
    const request = { task: "DAILY_REPORT", system: "", user: "" } as const;
    const fail = async (client: ReturnType<typeof make>) => {
      const error = await client.complete(request).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(LlmError);
      return error as LlmError;
    };
    const empty = JSON.stringify({ choices: [{ message: { content: "" } }] });
    const header = { [LITELLM_MODEL_HEADER]: " bedrock/apac.amazon.nova-lite-v1:0 " };
    const withHeader = await fail(make(empty, header));
    expect(withHeader).toMatchObject({ kind: "EMPTY", message: "EMPTY", model: "bedrock/apac.amazon.nova-lite-v1:0" });
    expect(withHeader.message).not.toContain("bedrock");
    expect(await fail(make("JSON이 아닌 글", header))).toMatchObject({ kind: "EMPTY", model: "bedrock/apac.amazon.nova-lite-v1:0" });
    expect(await fail(make(JSON.stringify({ choices: [{ message: { content: null } }] }), header))).toMatchObject({ kind: "EMPTY", model: "bedrock/apac.amazon.nova-lite-v1:0" });
    expect((await fail(make(empty))).model).toBeUndefined();
    expect((await fail(make(empty, { [LITELLM_MODEL_HEADER]: "  " }))).model).toBeUndefined();
    expect(new LlmError("NETWORK").model).toBeUndefined();
  });

  it("가짜 구현은 정한 모델 이름을 돌려준다", async () => {
    const answer = await createMockLlm({ DAILY_REPORT: () => "{}" }, "mock-x").complete({ task: "DAILY_REPORT", system: "", user: "" });
    expect(answer).toEqual({ content: "{}", model: "mock-x" });
  });

  it("HTTP 오류·빈 응답은 LlmError로 던진다", async () => {
    const make = (response: () => Response) => createOpenAiLlm({ baseUrl: "http://x/v1", model: "m", timeoutSec: 1, fetchImpl: (async () => response()) as unknown as typeof fetch });
    await expect(make(() => new Response("no", { status: 500 })).complete({ task: "DOCUMENT_EXTRACT", system: "", user: "" })).rejects.toMatchObject({ kind: "HTTP" });
    await expect(make(() => new Response(JSON.stringify({ choices: [{ message: { content: "" } }] }))).complete({ task: "DOCUMENT_EXTRACT", system: "", user: "" })).rejects.toBeInstanceOf(LlmError);
  });

  it("환경변수: mock·꺼짐·OpenAI 형식을 고른다", () => {
    const options = { timeoutSec: 1, mockResponders: {} };
    expect(createLlmFromEnv({ LLM_PROVIDER: "mock" }, options)?.modelName).toBe("mock");
    expect(createLlmFromEnv({}, options)).toBeNull();
    expect(createLlmFromEnv({ LLM_PROVIDER: "ollama" }, options)).toBeNull();
    expect(createLlmFromEnv({ LLM_PROVIDER: "ollama", LLM_BASE_URL: "http://localhost:11434/v1", LLM_MODEL: "m" }, options)?.modelName).toBe("m");
  });
});

describe("확인 완료 필수 항목 검사", () => {
  const base = { ...mockExtract(source("N01")).record };
  it("정상 기록은 문제가 없다", () => {
    expect(findProblemsForConfirmation(base)).toEqual([]);
  });
  it("빈 항목은 필드별 사유가 나온다", () => {
    const problems = findProblemsForConfirmation({ ...base, health: null, endTime: null, specialNote: "PRESENT", memo: null });
    expect(problems).toEqual(expect.arrayContaining([{ field: "health", reason: "REQUIRED" }, { field: "endTime", reason: "REQUIRED" }, { field: "memo", reason: "MEMO_REQUIRED" }]));
  });
  it("전화 미수신이면 건강·식사·복약·정서를 묻지 않는다", () => {
    const a01 = mockExtract(source("A01")).record;
    expect(findProblemsForConfirmation(a01)).toEqual([]);
  });
});

describe("칸 이름으로 이름 바꾸기", () => {
  it("등록 이름과 달라도 대상자 성명·작성자 칸의 값은 가명으로 바꾼다", async () => {
    const { maskLabeledNames } = await import("./pseudonymize.js");
    const out = maskLabeledNames("대상자 번호 TEST-S03\n대상자 성명 가상대상자03\n작성자 가상지원사C\n메모 가상대상자03");
    expect(out).toBe("대상자 번호 TEST-S03\n대상자 성명 대상자A\n작성자 지원사A\n메모 가상대상자03");
  });
});

describe("가짜 구현은 실제 PDF에서 뽑은 글로도 기대 JSON과 같다", () => {
  it.each(IDS)("%s", async (id) => {
    const { text } = await readPdfText(pdf(id));
    const out = mockExtract(text);
    const want = expected(id);
    const { recipientCode, memo, ...rest } = out.record;
    expect(recipientCode).toBe(want.record.recipientCode);
    expect(squash(String(memo ?? ""))).toBe(squash(String(want.record.memo ?? "")));
    for (const [key, value] of Object.entries(rest)) {
      expect(value, `${id}.${key}`).toEqual(want.record[key] ?? null);
    }
    expect(out.review.missing.sort()).toEqual([...want.review.missing].sort());
  });
});

describe("시연용 문서 eval/demo/D01.pdf", () => {
  it("N01과 같은 정상 기록이고 날짜만 2026-12-09다", async () => {
    const { text } = await readPdfText(new Uint8Array(readFileSync(new URL("demo/D01.pdf", EVAL))));
    const out = mockExtract(text);
    const n01 = expected("N01").record;
    expect(out.record.recipientCode).toBe("TEST-S01");
    expect(out.record.visitDate).toBe("2026-12-09");
    for (const [key, value] of Object.entries(out.record)) {
      if (key !== "visitDate" && key !== "memo") expect(value, key).toEqual(n01[key] ?? null);
    }
    expect(squash(String(out.record.memo))).toBe(squash(String(n01.memo)));
    expect(out.review).toEqual({ missing: [], ambiguous: [] });
  });
});
