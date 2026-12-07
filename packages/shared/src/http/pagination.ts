import { z } from "zod";
import { validationFailed } from "./errors.js";

// 공통 규약 5-3: 목록은 커서 방식(`?cursor=…&limit=20`, 최대 100). 오프셋을 쓰지 않습니다.
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

export const listQuerySchema = z.object({
  cursor: z.string().min(1).max(1024).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
});
export type ListQuery = z.infer<typeof listQuerySchema>;

/** 사건·보고서 목록 API의 `isTest` 파라미터. `true`/`false` 문자열만 받습니다. */
export const isTestQuerySchema = z.object({
  isTest: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
});

/**
 * 테스트 건을 결과에 넣을지 정합니다. 값이 없으면 목록은 넣고, 통계·관리자 개요는 뺍니다.
 * `isTest=true`는 넣기, `isTest=false`는 빼기입니다.
 */
export function includeTestRecords(isTest: boolean | undefined, scope: "list" | "stats"): boolean {
  if (isTest !== undefined) {
    return isTest;
  }
  return scope === "list";
}

export function encodeCursor(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/** 커서를 풀어 `schema`로 검사합니다. 깨졌거나 모양이 다르면 400 `VALIDATION_FAILED`(필드 `cursor`)입니다. */
export function decodeCursor<T>(cursor: string, schema: z.ZodType<T>): T {
  try {
    const raw: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    return schema.parse(raw);
  } catch {
    throw validationFailed([{ field: "cursor", reason: "invalid_cursor" }]);
  }
}
