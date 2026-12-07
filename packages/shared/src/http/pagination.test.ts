import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AppError } from "./errors.js";
import { decodeCursor, encodeCursor, includeTestRecords, isTestQuerySchema, listQuerySchema } from "./pagination.js";

describe("목록 쿼리", () => {
  it("값이 없으면 limit 20", () => {
    expect(listQuerySchema.parse({})).toEqual({ limit: 20 });
  });
  it("limit 100까지 받고 101부터는 거절한다", () => {
    expect(listQuerySchema.parse({ limit: "100" }).limit).toBe(100);
    expect(listQuerySchema.safeParse({ limit: "101" }).success).toBe(false);
    expect(listQuerySchema.safeParse({ limit: "0" }).success).toBe(false);
  });
});

describe("isTest", () => {
  it("값이 없으면 목록은 넣고 통계는 뺀다", () => {
    expect(includeTestRecords(undefined, "list")).toBe(true);
    expect(includeTestRecords(undefined, "stats")).toBe(false);
  });
  it("값이 있으면 그대로 따른다", () => {
    expect(includeTestRecords(true, "stats")).toBe(true);
    expect(includeTestRecords(false, "list")).toBe(false);
  });
  it("true·false 문자열만 받는다", () => {
    expect(isTestQuerySchema.parse({ isTest: "true" }).isTest).toBe(true);
    expect(isTestQuerySchema.parse({ isTest: "false" }).isTest).toBe(false);
    expect(isTestQuerySchema.parse({}).isTest).toBeUndefined();
    expect(isTestQuerySchema.safeParse({ isTest: "yes" }).success).toBe(false);
  });
});

describe("커서", () => {
  const schema = z.object({ createdAt: z.string(), id: z.string() });
  it("만든 커서를 다시 풀 수 있다", () => {
    const cursor = encodeCursor({ createdAt: "2026-12-07T00:00:00Z", id: "abc" });
    expect(decodeCursor(cursor, schema)).toEqual({ createdAt: "2026-12-07T00:00:00Z", id: "abc" });
  });
  it("깨진 커서는 400 VALIDATION_FAILED", () => {
    try {
      decodeCursor("%%%", schema);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("VALIDATION_FAILED");
      expect((error as AppError).httpStatus).toBe(400);
    }
  });
  it("모양이 다른 커서도 거절한다", () => {
    expect(() => decodeCursor(encodeCursor({ other: 1 }), schema)).toThrow(AppError);
  });
});
