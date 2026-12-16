import type { DailyReportLlmOutput } from "@ai-care/contracts";
import type { LlmClient } from "../documents/llm.js";
import type { PersonalInfoMasker } from "../documents/pseudonymize.js";
import type { Logger } from "../logger.js";
import { buildDailyReportContent, type BuildResult, type DailyReportInput } from "./daily-content.js";
import { buildDailyReportUserPrompt, buildGuardianInput, DAILY_REPORT_PROMPT_VERSION, generateDailyReportText, generateGuardianText, GUARDIAN_FALLBACK_TEXT } from "./prompt.js";

// 일일 리포트 본문 생성 (명세 04 F-RPT-02, 이슈 #115). 읽어 온 자료로 LLM 문장과 코드가 채우는 부분을 합쳐 돌려주기만 하고 DB는 건드리지 않습니다.
// LLM이 꺼졌거나 끝내 실패해도 던지지 않습니다. 코드가 채운 부분과 `AI_GENERATION_FAILED` 표시를 돌려줍니다.

export interface GenerateDailyReportDeps {
  /** `null`이면 LLM이 꺼진 것으로 봅니다. */
  llm: LlmClient | null;
  /** `report.generate_retry_count` */
  generateRetryCount: number;
  logger: Logger;
}

export interface GeneratedDailyReport extends BuildResult {
  aiStatus: "OK" | "FAILED";
  /** 원본용 문장을 만든 실제 모델. 응답을 받지 못했으면 설정값(LLM이 꺼졌으면 `null`)입니다(결정 002, 이슈 #412). */
  modelName: string | null;
  promptVersion: string;
  generationMs: number;
}

export async function generateDailyReport(deps: GenerateDailyReportDeps, input: DailyReportInput, masker: PersonalInfoMasker, traceId: string): Promise<GeneratedDailyReport> {
  const { llm, logger, generateRetryCount } = deps;
  const started = Date.now();
  const original = await generateOriginal();
  const { content, anomalies } = buildDailyReportContent(input, original.output, masker.restoreNamesOnly);
  content.guardian = await generateGuardian();
  return {
    content,
    anomalies,
    aiStatus: original.output ? "OK" : "FAILED",
    modelName: original.model ?? llm?.modelName ?? null,
    promptVersion: DAILY_REPORT_PROMPT_VERSION,
    generationMs: Date.now() - started,
  };

  async function generateOriginal(): Promise<{ output: DailyReportLlmOutput | null; model: string | null; isLlmDown: boolean }> {
    if (!llm) {
      return { output: null, model: null, isLlmDown: true };
    }
    const prompt = buildDailyReportUserPrompt(buildDailyReportLlmInput(input, masker));
    if (masker.hasNameLeft(prompt)) {
      // 바꾸고도 이름이 남았다면 보내지 않습니다(로그에는 이름을 적지 않음).
      logger.error("이름을 바꾼 뒤에도 이름이 남아 LLM에 보내지 않음", { traceId });
      return { output: null, model: null, isLlmDown: false };
    }
    const result = await generateDailyReportText(llm, prompt, generateRetryCount);
    if (!result.ok) {
      logger.warn("일일 리포트 문장 생성 실패", { traceId, reason: result.reason });
      return { output: null, model: result.model, isLlmDown: result.reason === "LLM_ERROR" };
    }
    return { output: result.output, model: result.model, isLlmDown: false };
  }

  /** 보호자용은 허용 목록의 값만 넣어 따로 부릅니다. 원본용 호출이 재시도까지 모두 실패했으면 같은 시간을 또 기다리지 않고 고정 문구를 씁니다. */
  async function generateGuardian(): Promise<BuildResult["content"]["guardian"]> {
    const fallback = { summaryLine: GUARDIAN_FALLBACK_TEXT, recommendations: [] };
    if (!llm || original.isLlmDown) {
      return fallback;
    }
    const result = await generateGuardianText(llm, buildGuardianInput(content, input.visitLogs), generateRetryCount);
    if (!result.ok) {
      logger.warn("보호자용 문장 생성 실패, 고정 문구를 씀", { traceId, reason: result.reason });
      return fallback;
    }
    return { summaryLine: result.output.summaryLine.trim(), recommendations: result.output.recommendations.map((text) => text.trim()).filter((text) => text !== "") };
  }
}

/** 원본용 요청에 넣는 자료. 글(메모)은 가명 처리하고, 대상자 이름·주소·전화번호·생년월일 칸은 넣지 않습니다. */
function buildDailyReportLlmInput(input: DailyReportInput, masker: PersonalInfoMasker): unknown {
  return {
    date: input.date,
    visitLogs: input.visitLogs.map((log) => ({
      id: log.id,
      serviceType: log.serviceType,
      startTime: log.startTime,
      endTime: log.endTime,
      health: log.health,
      mealStatus: log.mealStatus,
      mealCount: log.mealCount,
      medication: log.medication,
      emotion: log.emotion,
      specialNote: log.specialNote,
      callResult: log.callResult,
      voiceAbnormality: log.voiceAbnormality,
      memo: log.memo === null ? null : masker.mask(log.memo),
    })),
    incidents: input.incidents.map((incident) => ({ id: incident.id, type: incident.type, outcome: incident.outcome })),
    anomalies: buildDailyReportContent(input, null)
      .anomalies.filter((anomaly) => anomaly.code !== "AI_GENERATION_FAILED")
      .map(({ code, refId }) => ({ code, refId })),
  };
}
