import { describe, expect, it } from "vitest";
import { absenceOpsAlert, decideFirstStepAbsence } from "./absence.js";
import { opsAlertInputSchema } from "../ops-alert/catalog.js";

// 담당자 부재를 1단계에 어떻게 적용하는지(명세 02 F-RCP-06, 부록 B 101·179번, #194).

describe("decideFirstStepAbsence", () => {
  const assignees = { first: "u1", second: "u2" };

  it("1차만 부재이면 2차 단계로 바로 시작한다", () => {
    expect(decideFirstStepAbsence(assignees, new Set(["u1"]))).toBe("FIRST_ABSENT");
  });

  it("1·2차 모두 부재이면 정상 체인이고 운영에 알린다", () => {
    expect(decideFirstStepAbsence(assignees, new Set(["u1", "u2"]))).toBe("ALL_ABSENT");
  });

  it("2차만 부재이거나 아무도 부재가 아니면 적용하지 않는다", () => {
    expect(decideFirstStepAbsence(assignees, new Set(["u2"]))).toBe("NONE");
    expect(decideFirstStepAbsence(assignees, new Set())).toBe("NONE");
  });

  it("1차가 부재여도 2차 배정이 없으면 적용하지 않는다", () => {
    expect(decideFirstStepAbsence({ first: "u1", second: null }, new Set(["u1"]))).toBe("NONE");
  });

  it("1차 배정이 없으면 적용하지 않는다", () => {
    expect(decideFirstStepAbsence({ first: null, second: "u2" }, new Set(["u2"]))).toBe("NONE");
  });
});

describe("absenceOpsAlert", () => {
  it("사건 ID와 사유 코드만 싣는 운영 알림 형식이다", () => {
    const alert = absenceOpsAlert({ id: "11111111-1111-4111-8111-111111111111", traceId: "trace-1" });
    expect(opsAlertInputSchema.parse(alert)).toMatchObject({ kind: "ASSIGNEES_ALL_ABSENT", subjectId: alert.subjectId, stage: 1, reason: "ALL_ASSIGNEES_ABSENT" });
  });
});
