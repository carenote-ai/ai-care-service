import type { ChatAnswer, ChatQuestionRequest } from "@ai-care/contracts";
import {
  AppError,
  appErrorOf,
  chatAnswerDurationSeconds,
  chatAnswerSources,
  chatAnswersTotal,
  chatGuardrailBlockedTotal,
  chatRemovedSentencesTotal,
  createAuditLog,
  type DetectionConfig,
  type Logger,
} from "@ai-care/shared";
import { createAuditStore, type schema } from "@ai-care/shared/db";
import { NOOP_GUARDRAIL, type LlmClient, type LlmGuardrail, type LlmRequest } from "@ai-care/shared/documents";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  aggregateAnswer,
  answerFrom,
  buildChatUserPrompt,
  CHAT_SYSTEM_PROMPT,
  checkSentences,
  isAggregateQuestion,
  notFoundAnswer,
  parseLlmOutput,
  unavailableAnswer,
} from "./answer.js";
import type { ReportSearchChunk, ReportSearchResult, ReportSearchScope } from "./search.service.js";
import type { ChatConcurrencyGate, ChatRateLimiter } from "./usage-limit.js";

// 보고서 질문 응답 (명세 08 F-CHAT-03, 06장 2-7·8-8, 이슈 #167).
// API가 LLM을 직접 부르는 유일한 자리입니다(F-RPT-02 1번의 예외, `[팀장 결정 12/4]`, 부록 B 124번). 긴급 경로는 이 모듈을 쓰지 않습니다.
// 질문·답 원문과 대화는 저장하지 않고 로그에도 남기지 않습니다(S1, 보안 확인 전, 부록 B 123번). 로그에는 개수와 종류만 남깁니다.

export type ChatActorRole = "CARE_WORKER" | "SOCIAL_WORKER" | "GUARDIAN";

export interface ChatActor {
  userId: string;
  role: ChatActorRole;
}

export type ChatSearch = (user: { userId: string }, question: string, scope: ReportSearchScope) => Promise<ReportSearchResult>;

export interface ChatServiceDeps {
  db: NodePgDatabase<typeof schema>;
  logger: Logger;
  /** `chat.llm_timeout_sec` (대체 모델 전환과 형식 재요청까지 포함한 전체 시간) */
  config: Pick<DetectionConfig["chat"], "llm_timeout_sec">;
  /** 권한 기반 검색(#166). 임베딩·가명 키 설정이 없으면 `null`이고, 그때는 `LLM_UNAVAILABLE`로 답합니다. */
  search: ChatSearch | null;
  /** 챗봇 LLM. 꺼져 있으면 `null`이고 `LLM_UNAVAILABLE`로 답합니다. */
  llm: LlmClient | null;
  /** 가드레일 훅. 내용이 보안 확인 전이라 기본은 빈 훅입니다(#115와 같은 방식). */
  guardrail?: LlmGuardrail;
  rateLimiter: ChatRateLimiter;
  gate: ChatConcurrencyGate;
  /** 기능 표시 `isStatisticsScreenEnabled`(G-29) */
  isStatisticsScreenEnabled: boolean;
  /** 시험에서 시각을 고정할 때 */
  now?: () => number;
}

/** 원문 없이 남기는 기록. 같은 값을 지표(F-OPS-02 `/metrics`, #168)로도 셉니다. */
interface AnswerStats {
  answer: ChatAnswer;
  reportIds: string[];
  removedSentenceCount: number;
  guardrailBlockedCount: number;
  llmCallCount: number;
}

class LlmUnavailable extends Error {
  constructor(readonly reason: "TIMEOUT" | "FAILED" | "BAD_FORMAT" | "GUARDRAIL") {
    super(reason);
  }
}

export function createChatService(deps: ChatServiceDeps) {
  const { db, logger, config, search, llm, rateLimiter, gate } = deps;
  const guardrail = deps.guardrail ?? NOOP_GUARDRAIL;
  const now = deps.now ?? Date.now;
  const audit = createAuditLog({ store: createAuditStore(db) });

  /** 남은 시간 안에 한 번 부릅니다. 넘으면 `TIMEOUT`. 늦게 온 답은 버립니다. */
  async function completeWithin(client: LlmClient, request: LlmRequest, deadlineMs: number): Promise<string> {
    const remainingMs = deadlineMs - now();
    if (remainingMs <= 0) throw new LlmUnavailable("TIMEOUT");
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new LlmUnavailable("TIMEOUT")), remainingMs);
    });
    try {
      return (await Promise.race([client.complete(request), timeout])).content;
    } catch (error) {
      if (error instanceof LlmUnavailable) throw error;
      throw new LlmUnavailable("FAILED");
    } finally {
      clearTimeout(timer);
    }
  }

  /** 가드레일을 앞뒤에 두고 부릅니다. 형식이 틀리면 한 번 더, 또 틀리면 실패입니다. */
  async function askLlm(client: LlmClient, maskedQuestion: string, chunks: readonly ReportSearchChunk[], deadlineMs: number, stats: AnswerStats) {
    let request: LlmRequest;
    try {
      request = await guardrail.beforeRequest({ task: "CHAT", system: CHAT_SYSTEM_PROMPT, user: buildChatUserPrompt(maskedQuestion, chunks) });
    } catch {
      throw new LlmUnavailable("GUARDRAIL");
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      stats.llmCallCount += 1;
      const content = await completeWithin(client, request, deadlineMs);
      let checked: string;
      try {
        checked = (await guardrail.afterResponse(request, { content, model: client.modelName })).content;
      } catch {
        throw new LlmUnavailable("GUARDRAIL");
      }
      const output = parseLlmOutput(checked);
      if (output) return output;
    }
    throw new LlmUnavailable("BAD_FORMAT");
  }

  async function answer(actor: ChatActor, body: ChatQuestionRequest, stats: AnswerStats): Promise<ChatAnswer> {
    // 집계 질문은 LLM과 검색 없이 안내만 합니다(3번).
    if (isAggregateQuestion(body.question)) {
      return aggregateAnswer(actor.role === "SOCIAL_WORKER" && deps.isStatisticsScreenEnabled);
    }
    const release = gate.tryAcquire();
    if (!release) throw appErrorOf("CHAT_BUSY");
    try {
      const deadlineMs = now() + config.llm_timeout_sec * 1000;
      if (!search) return unavailableAnswer([]);
      let result: ReportSearchResult;
      try {
        result = await search(actor, body.question, { recipientId: body.recipientId, reportId: body.reportId });
      } catch (error) {
        // 권한 밖 범위(403) 같은 정해진 오류는 그대로 돌려줍니다. 임베딩 실패 등은 답할 수 없음입니다.
        if (error instanceof AppError) throw error;
        logger.warn("챗봇 검색 실패", { reason: error instanceof Error ? error.name : "알 수 없음" });
        return unavailableAnswer([]);
      }
      stats.reportIds = [...new Set(result.chunks.map((chunk) => chunk.reportId))];
      if (result.chunks.length === 0) return notFoundAnswer();
      if (!llm) return unavailableAnswer(result.chunks);
      try {
        const output = await askLlm(llm, result.maskedQuestion, result.chunks, deadlineMs, stats);
        const { kept, removedCount } = checkSentences(output, result.chunks);
        stats.removedSentenceCount = removedCount;
        return answerFrom(kept, result.chunks, result.visibleNames);
      } catch (error) {
        if (!(error instanceof LlmUnavailable)) throw error;
        if (error.reason === "GUARDRAIL") stats.guardrailBlockedCount += 1;
        logger.warn("챗봇 LLM 답을 쓸 수 없음", { reason: error.reason });
        return unavailableAnswer(result.chunks);
      }
    } finally {
      release();
    }
  }

  return {
    /** 질문 하나에 답합니다. 횟수를 넘으면 429 `CHAT_RATE_LIMITED`, 동시에 기다리는 질문이 많으면 503 `CHAT_BUSY`입니다. */
    async ask(actor: ChatActor, body: ChatQuestionRequest, traceId: string): Promise<ChatAnswer> {
      const limited = await rateLimiter.hit(actor.userId);
      if (!limited.isAllowed) throw appErrorOf("CHAT_RATE_LIMITED", { retryAfterSec: limited.retryAfterSec });

      const startedAt = now();
      const stats: AnswerStats = { answer: notFoundAnswer(), reportIds: [], removedSentenceCount: 0, guardrailBlockedCount: 0, llmCallCount: 0 };
      stats.answer = await answer(actor, body, stats);

      // 감사 로그: 사용자, 시각, 검색된 보고서 ID(02 F-OPS-05 보고서 행 "보고서 질문(챗봇)", 부록 B 167번). 질문·답 원문은 넣지 않습니다.
      await audit.record({
        action: "REPORT_QUESTION_ASKED",
        actor: { type: "USER", id: actor.userId },
        targetId: null,
        result: "SUCCESS",
        detail: { reportIds: stats.reportIds },
        traceId,
      });
      logger.info("챗봇 질문 응답", {
        traceId,
        answerType: stats.answer.answerType,
        durationMs: now() - startedAt,
        sourceCount: stats.answer.sources.length,
        removedSentenceCount: stats.removedSentenceCount,
        guardrailBlockedCount: stats.guardrailBlockedCount,
        llmCallCount: stats.llmCallCount,
      });
      // 지표(08 F-CHAT-03 9번, F-OPS-02 #168). 위 기록과 같은 값을 원문 없이 셉니다.
      const answerType = stats.answer.answerType;
      chatAnswersTotal.inc({ answer_type: answerType });
      chatAnswerDurationSeconds.observe({ answer_type: answerType }, (now() - startedAt) / 1000);
      chatAnswerSources.observe(undefined, stats.answer.sources.length);
      chatRemovedSentencesTotal.inc(undefined, stats.removedSentenceCount);
      chatGuardrailBlockedTotal.inc(undefined, stats.guardrailBlockedCount);
      return stats.answer;
    },
  };
}
