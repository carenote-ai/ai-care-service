import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { codeValues, readRepoFile, section, tableRows } from "../test-helpers.js";
import { AdminAgencyUpdatedDetail, AdminFallSensitivityChangedDetail, AdminLlmModelChangedDetail, AuditAction, AuditLogListItem, AuditLogListQuery, AuditTargetType } from "./index.js";

const spec = readRepoFile("docs", "02-requirements", "상세_기능_명세서", "02_계정_대상자_기기.md");

describe("명세 F-OPS-05 표와 contracts의 동작 코드가 같다", () => {
  // "| 분류 | 동작 코드 (대상 종류) |" 표. 칸 안에는 동작 코드와 대상 종류가 섞여 있어 대상 종류를 뺍니다.
  const table = section(spec, "F-OPS-05")
    .split("\n")
    .filter((line, index, lines) => line.startsWith("|") && lines.slice(0, index + 1).some((l) => l.startsWith("| 분류 | 동작 코드")))
    .join("\n");
  const targetTypes: readonly string[] = AuditTargetType.options;
  const codes = tableRows(table).flatMap((row) => codeValues(row[1] ?? "").filter((value) => !targetTypes.includes(value)));

  it("명세 표의 코드가 순서까지 같다 (49개)", () => {
    expect(codes).toHaveLength(49);
    expect([...AuditAction.options]).toEqual(codes);
  });
});

const row = {
  id: randomUUID(),
  occurredAt: "2026-12-10T09:30:00+09:00",
  actorType: "USER",
  actorId: randomUUID(),
  action: "REPORT_VIEWED",
  targetType: "REPORT",
  targetId: randomUUID(),
  result: "SUCCESS",
};

describe("감사 로그 목록 `GET /audit-logs` (F-ADM-03)", () => {
  it("쿼리가 없으면 limit 20만 채운다", () => {
    expect(AuditLogListQuery.parse({})).toEqual({ limit: 20 });
  });

  it("기간·사용자·동작 필터와 커서를 받는다", () => {
    const actorId = randomUUID();
    const query = AuditLogListQuery.parse({
      from: "2026-12-01T00:00:00+09:00",
      to: "2026-12-10T00:00:00+09:00",
      actorId,
      action: "ACCOUNT_APPROVED",
      cursor: "abc",
      limit: "100",
    });
    expect(query).toEqual({ from: "2026-12-01T00:00:00+09:00", to: "2026-12-10T00:00:00+09:00", actorId, action: "ACCOUNT_APPROVED", cursor: "abc", limit: 100 });
  });

  it("limit은 최대 100", () => {
    expect(AuditLogListQuery.safeParse({ limit: "101" }).success).toBe(false);
  });

  it("모르는 동작 코드, UUID가 아닌 사용자, 오프셋 없는 시각을 거부한다", () => {
    expect(AuditLogListQuery.safeParse({ action: "UNKNOWN_ACTION" }).success).toBe(false);
    expect(AuditLogListQuery.safeParse({ actorId: "홍길동" }).success).toBe(false);
    expect(AuditLogListQuery.safeParse({ from: "2026-12-01T00:00:00" }).success).toBe(false);
  });

  it("`to`가 `from`보다 앞이거나 같으면 거부한다", () => {
    const same = AuditLogListQuery.safeParse({ from: "2026-12-10T00:00:00+09:00", to: "2026-12-10T00:00:00+09:00" });
    expect(same.success).toBe(false);
    expect(same.error?.issues[0]?.path).toEqual(["to"]);
  });

  it("한 줄을 받는다. 시스템 동작은 `actorId`, 대상 ID가 없는 동작은 `targetId`가 null이다", () => {
    expect(AuditLogListItem.parse(row)).toEqual(row);
    const system = { ...row, actorType: "SYSTEM", actorId: null, action: "ADMIN_SETTINGS_VIEWED", targetType: "SETTINGS", targetId: null };
    expect(AuditLogListItem.parse(system)).toEqual(system);
  });

  it("허용 목록에 `detail`·`eventId`·`traceId`가 없다", () => {
    expect(Object.keys(AuditLogListItem.shape).sort()).toEqual(["action", "actorId", "actorType", "id", "occurredAt", "result", "targetId", "targetType"]);
  });
});

describe("`ADMIN_LLM_MODEL_CHANGED` (F-ADM-04, F-OPS-05)", () => {
  it("대상 종류는 `SETTINGS`이고 동작 코드 목록에 있다", () => {
    expect(AuditAction.options).toContain("ADMIN_LLM_MODEL_CHANGED");
    expect(AuditTargetType.options).toContain("SETTINGS");
  });

  it("`detail`은 작업, 이전 별칭, 새 별칭만 받는다", () => {
    const detail = { task: "DAILY_REPORT", previousModel: "report", newModel: "ollama" };
    expect(AdminLlmModelChangedDetail.parse(detail)).toEqual(detail);
    expect(AdminLlmModelChangedDetail.safeParse({ ...detail, baseUrl: "http://x" }).success).toBe(false);
    expect(AdminLlmModelChangedDetail.safeParse({ task: "DAILY_REPORT", newModel: "ollama" }).success).toBe(false);
    expect(AdminLlmModelChangedDetail.safeParse({ ...detail, task: "TRANSLATE" }).success).toBe(false);
  });
});

describe("`ADMIN_FALL_SENSITIVITY_CHANGED` (F-ADM-04, F-OPS-05, #672)", () => {
  it("동작 코드 목록에 있다", () => {
    expect(AuditAction.options).toContain("ADMIN_FALL_SENSITIVITY_CHANGED");
  });

  it("`detail`은 이전 묶음과 새 묶음만 받는다", () => {
    const detail = { previousPreset: "normal", newPreset: "sit" };
    expect(AdminFallSensitivityChangedDetail.parse(detail)).toEqual(detail);
    expect(AdminFallSensitivityChangedDetail.safeParse({ ...detail, hipDropRatio: 0.2 }).success).toBe(false);
    expect(AdminFallSensitivityChangedDetail.safeParse({ newPreset: "sit" }).success).toBe(false);
    expect(AdminFallSensitivityChangedDetail.safeParse({ ...detail, newPreset: "extreme" }).success).toBe(false);
  });
});

describe("`ADMIN_AGENCY_UPDATED` (F-RCP-01, F-OPS-05, #896)", () => {
  it("동작 코드 목록에 있다", () => {
    expect(AuditAction.options).toContain("ADMIN_AGENCY_UPDATED");
  });

  it("`detail`은 기관 ID와 바뀐 항목 이름만 받는다", () => {
    const detail = { agencyId: randomUUID(), changedFields: ["reportEmail"] };
    expect(AdminAgencyUpdatedDetail.parse(detail)).toEqual(detail);
    expect(AdminAgencyUpdatedDetail.safeParse({ ...detail, newReportEmail: "a@b.kr" }).success).toBe(false);
    expect(AdminAgencyUpdatedDetail.safeParse({ ...detail, changedFields: [] }).success).toBe(false);
    expect(AdminAgencyUpdatedDetail.safeParse({ ...detail, changedFields: ["address"] }).success).toBe(false);
  });
});
