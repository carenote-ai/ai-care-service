// 보고서 챗봇 (명세 v0.13, 6장 8-8, F-CHAT-03).
import { z } from "zod";
import { ChatAnswerType, ReportType } from "../enums/index.js";
import { DateOnly, Uuid } from "../common.js";

/** 서버가 검사하기 전의 LLM 출력. `chunkIds`가 비었거나 검색되지 않은 조각을 가리키는 문장은 서버가 지웁니다. */
export const ChatLlmOutput = z.object({
  sentences: z.array(z.object({ text: z.string(), chunkIds: z.array(z.string()) })),
});
export type ChatLlmOutput = z.infer<typeof ChatLlmOutput>;

export const ChatSource = z.looseObject({
  no: z.number().int().positive(),
  reportId: z.uuid(),
  reportType: ReportType,
  reportDate: DateOnly,
  section: z.number().int().nonnegative(),
  sectionName: z.string(),
});
export type ChatSource = z.infer<typeof ChatSource>;

/** `POST /chat/questions` 응답의 `data`. */
export const ChatAnswer = z.looseObject({
  answerType: ChatAnswerType,
  sentences: z.array(z.looseObject({ text: z.string(), sourceNos: z.array(z.number().int().positive()) })),
  sources: z.array(ChatSource),
  /** 사회복지사이고 `SW-040`이 있을 때만 `true`. */
  statisticsLink: z.boolean(),
});
export type ChatAnswer = z.infer<typeof ChatAnswer>;

/**
 * `POST /chat/questions`의 요청 본문(6장 2-7). 범위는 `recipientId`와 `reportId` 중 하나만 고르거나, 둘 다 없으면 볼 수 있는 대상자 전체입니다.
 * 모르는 필드는 거부합니다(400 `VALIDATION_FAILED`).
 */
export const ChatQuestionRequest = z
  .strictObject({
    question: z.string().trim().min(1).max(500),
    recipientId: Uuid.optional(),
    reportId: Uuid.optional(),
  })
  .refine((body) => body.recipientId === undefined || body.reportId === undefined, { message: "recipientId와 reportId 중 하나만 보낼 수 있습니다", path: ["reportId"] });
export type ChatQuestionRequest = z.infer<typeof ChatQuestionRequest>;
