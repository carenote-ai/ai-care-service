import { randomUUID } from "node:crypto";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import type { Logger } from "../logger.js";
import { recordHttpRequest } from "../metrics/http.js";
import { errorBody } from "./envelope.js";
import { AppError, COMMON_ERRORS, type FieldIssue } from "./errors.js";

declare module "fastify" {
  interface FastifyRequest {
    /** 요청마다 만들거나 이어 받은 추적 ID. 응답 헤더 `X-Trace-Id`와 본문 `meta.traceId`가 같은 값입니다. */
    traceId: string;
  }
}

export const TRACE_HEADER = "x-trace-id";
const TRACE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export interface RegisterCommonOptions {
  logger: Logger;
}

/** 요청 헤더의 추적 ID가 모양에 맞으면 이어 받고, 아니면 새로 만듭니다. */
export function resolveTraceId(headerValue: string | string[] | undefined): string {
  const candidate = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  return candidate !== undefined && TRACE_ID_PATTERN.test(candidate) ? candidate : randomUUID();
}

function fieldIssuesOf(error: FastifyError): FieldIssue[] {
  const validation = error.validation ?? [];
  return validation.map((item) => {
    const params = item.params as { issue?: { code?: string; path?: PropertyKey[] } } | undefined;
    const path = params?.issue?.path;
    const field = path !== undefined && path.length > 0 ? path.map(String).join(".") : item.instancePath.replace(/^\//, "").replaceAll("/", ".");
    return { field, reason: params?.issue?.code ?? item.keyword };
  });
}

function send(reply: FastifyReply, request: FastifyRequest, status: number, code: string, message: string, details: unknown): FastifyReply {
  return reply.status(status).send(errorBody(request.traceId, code, message, details));
}

/**
 * API 서버 공통 설정: 추적 ID, 요청 로그(본문·쿼리 없음), zod 검증, 오류 처리기, 404 처리기.
 * 라우트를 등록하기 전에 한 번 부릅니다.
 */
export function registerCommon(app: FastifyInstance, options: RegisterCommonOptions): void {
  const { logger } = options;

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest("traceId", "");

  app.addHook("onRequest", async (request, reply) => {
    request.traceId = resolveTraceId(request.headers[TRACE_HEADER]);
    reply.header(TRACE_HEADER, request.traceId);
  });

  app.addHook("onResponse", async (request, reply) => {
    // 본문과 쿼리 문자열은 남기지 않습니다. 경로는 `?` 앞까지만 남깁니다.
    logger.info("요청 처리", {
      traceId: request.traceId,
      method: request.method,
      path: request.url.split("?")[0],
      statusCode: reply.statusCode,
      durationMs: Math.round(reply.elapsedTime),
    });
    // 지표 라벨에는 실제 경로 대신 경로 틀을 씁니다(ID가 라벨이 되지 않게). 맞는 경로가 없으면 `unmatched`입니다.
    recordHttpRequest({
      method: request.method,
      route: request.is404 ? undefined : request.routeOptions.url,
      statusCode: reply.statusCode,
      durationSec: reply.elapsedTime / 1000,
    });
  });

  app.setNotFoundHandler((request, reply) => {
    const base = COMMON_ERRORS.RESOURCE_NOT_FOUND;
    return send(reply, request, base.httpStatus, base.code, base.message, null);
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof AppError) {
      return send(reply, request, error.httpStatus, error.code, error.message, error.details);
    }
    if (error.validation !== undefined || error.statusCode === 400) {
      const base = COMMON_ERRORS.VALIDATION_FAILED;
      const fields = error.validation !== undefined ? fieldIssuesOf(error) : [];
      return send(reply, request, base.httpStatus, base.code, base.message, { fields });
    }
    const base = COMMON_ERRORS.INTERNAL_ERROR;
    logger.error("처리하지 못한 예외", { traceId: request.traceId, err: error });
    return send(reply, request, base.httpStatus, base.code, base.message, null);
  });
}
