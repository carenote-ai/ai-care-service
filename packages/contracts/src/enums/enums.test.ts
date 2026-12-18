import { describe, expect, it } from "vitest";
import { codeValues, readRepoFile, section, tableRows } from "../test-helpers.js";
import { ENUMS, EscalationMode, EscalationPhase, IncidentStatus, NotificationType } from "./index.js";

const convention = readRepoFile("docs", "00-common", "공통_규약.md");
const spec = readRepoFile("docs", "02-requirements", "상세_기능_명세서", "01_공통_기준.md");

const values = (name: keyof typeof ENUMS): string[] => [...ENUMS[name].options];

describe("공통 규약 4-1~4-5와 contracts의 값이 같다", () => {
  const firstColumn = (heading: string) => tableRows(section(convention, heading)).flatMap((row) => codeValues(row[0] ?? ""));

  it.each([
    ["4-1. 사건 상태", "IncidentStatus"],
    ["4-2. 알림 전달 상태", "NotificationStatus"],
    ["4-3. 조치 종류", "ActionType"],
    ["4-4. 보고서 상태", "ReportStatus"],
  ] as const)("%s → %s", (heading, name) => {
    expect(firstColumn(heading)).toEqual(values(name));
  });

  it("4-5. 사용자 역할 → Role", () => {
    const firstLine = section(convention, "4-5. 사용자 역할").trim().split("\n")[0] ?? "";
    expect(codeValues(firstLine)).toEqual(values("Role"));
  });

  it("4-6에 이름이 있는 enum은 모두 contracts에 있다", () => {
    const listed = [...section(convention, "4-6. 그 밖의 enum").matchAll(/`([A-Z][A-Za-z]+)`/g)].map((m) => m[1] as string);
    const enumNames = listed.filter((name) => /^[A-Z][a-z]/.test(name));
    for (const name of enumNames) expect(ENUMS, name).toHaveProperty(name);
  });
});

describe("명세 1장 4-4와 contracts의 값이 같다", () => {
  const rows = tableRows(section(spec, "4-4. 추가로 필요한 값"));
  // "IncidentStatus 추가"처럼 이름 뒤에 "추가"가 붙은 행은 규약 4-1~4-5와 비교합니다.
  const enumRows = rows.filter((row) => /^`[A-Za-z]+`$/.test(row[0] ?? ""));

  it("표의 행이 23개 이상이다", () => {
    expect(enumRows.length).toBeGreaterThanOrEqual(23);
  });

  it.each(enumRows.map((row) => [row[0]?.replaceAll("`", "") ?? "", row[1] ?? ""]))("%s", (name, cell) => {
    const removed = [...cell.matchAll(/`([A-Z][A-Z0-9_]*)`는 없앰/g)].map((m) => m[1]);
    const expected = codeValues(cell).filter((value) => !removed.includes(value));
    expect(ENUMS, `${name}이 contracts에 없음`).toHaveProperty(name);
    expect(values(name as keyof typeof ENUMS)).toEqual(expected);
  });

  it("'추가' 행의 값도 들어 있다", () => {
    const added = rows.filter((row) => /추가$/.test(row[0] ?? ""));
    for (const row of added) {
      const name = /`([A-Za-z]+)`/.exec(row[0] ?? "")?.[1] as keyof typeof ENUMS;
      for (const value of codeValues(row[1] ?? "")) expect(values(name)).toContain(value);
    }
  });
});

describe("지운 값과 더한 값", () => {
  it("사건 상태 DETECTED가 없다 (풀스택 결정 2026-12-04)", () => {
    expect(IncidentStatus.options).not.toContain("DETECTED");
  });

  it("HELP_GRACE, SESSION_EXPIRING, ASSIGNMENT_CHANGED, VISIT_LOG_CHANGED가 있다", () => {
    expect(EscalationPhase.options).toContain("HELP_GRACE");
    expect(NotificationType.options).toEqual(expect.arrayContaining(["SESSION_EXPIRING", "ASSIGNMENT_CHANGED", "VISIT_LOG_CHANGED", "RECIPIENT_ACTIVATED"]));
  });

  it("INCIDENT_REALERT, INCIDENT_DELAYED, 알림 방식 DELAYED, REALERT가 없다", () => {
    expect(NotificationType.options).not.toContain("INCIDENT_REALERT");
    expect(NotificationType.options).not.toContain("INCIDENT_DELAYED");
    expect(EscalationMode.options).not.toContain("DELAYED");
    expect(EscalationPhase.options).not.toContain("REALERT");
  });

  it("enum 값은 UPPER_SNAKE_CASE이고 겹치지 않는다", () => {
    for (const [name, schema] of Object.entries(ENUMS)) {
      for (const value of schema.options) expect(value, name).toMatch(/^[A-Z][A-Z0-9_]*$/);
      expect(new Set(schema.options).size, name).toBe(schema.options.length);
    }
  });
});
