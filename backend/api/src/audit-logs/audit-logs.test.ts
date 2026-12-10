import { AuditAction, AuditLogListQuery, AuditTargetType } from "@ai-care/contracts";
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPES, AppError, encodeCursor, targetTypeOf } from "@ai-care/shared";
import { describe, expect, it } from "vitest";
import { isDbTimestampText, listAuditLogs } from "./audit-logs.service.js";

// DB 없이 도는 시험. 기록 쪽(`packages/shared/src/audit/actions.ts`)과 조회 쪽(contracts)의 값 목록이 어긋나지 않는지 봅니다.

describe("기록 쪽 동작 코드와 contracts가 맞는다 (#192)", () => {
  it("기록 쪽의 동작 코드는 모두 contracts `AuditAction`에 있다", () => {
    const known: readonly string[] = AuditAction.options;
    expect(AUDIT_ACTIONS.filter((action) => !known.includes(action))).toEqual([]);
  });

  it("대상 종류 목록이 같고, 동작마다 정한 대상 종류가 contracts에 있다", () => {
    expect([...AUDIT_TARGET_TYPES]).toEqual([...AuditTargetType.options]);
    for (const action of AUDIT_ACTIONS) expect(AuditTargetType.options, action).toContain(targetTypeOf(action));
  });
});

describe("listAuditLogs 서비스 계층의 역할 검사 (#192)", () => {
  it.each(["CARE_WORKER", "SOCIAL_WORKER", "GUARDIAN"] as const)("%s는 DB를 읽기 전에 AUTH_ROLE_FORBIDDEN", async (role) => {
    const db = new Proxy({}, { get: () => { throw new Error("DB를 읽으면 안 됨"); } });
    const error = await listAuditLogs(db as never, { role }, AuditLogListQuery.parse({})).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe("AUTH_ROLE_FORBIDDEN");
  });
});

describe("커서의 시각 검사 (#192)", () => {
  const noDb = () => new Proxy({}, { get: () => { throw new Error("DB를 읽으면 안 됨"); } });
  const id = "00000000-0000-4000-8000-000000000001";

  it.each(["2026-12-10 00:31:02.123456+00", "2026-12-10 09:31:02+09", "2026-12-10 00:31:02.1-03:30", "2024-02-29 23:59:59.999999+00"])("DB 시각 문자열 %s는 통과", (text) => {
    expect(isDbTimestampText(text)).toBe(true);
  });

  it.each(["abc", "", "2026-12-10T00:31:02Z", "2026-12-10 00:31:02", "2026-02-30 00:00:00+00", "2026-13-01 00:00:00+00", "2026-12-10 24:00:00+00", "2026-12-10 00:31:02+99"])(
    "%s는 거부",
    (text) => {
      expect(isDbTimestampText(text)).toBe(false);
    },
  );

  it("시각이 아닌 커서는 DB를 읽기 전에 400 VALIDATION_FAILED (DB 변환 오류 500이 되지 않음)", async () => {
    const cursor = encodeCursor({ t: "abc", i: id });
    const error = await listAuditLogs(noDb() as never, { role: "ADMIN" }, AuditLogListQuery.parse({ cursor })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe("VALIDATION_FAILED");
  });
});
