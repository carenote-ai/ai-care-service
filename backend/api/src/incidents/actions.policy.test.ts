import { randomUUID } from "node:crypto";
import type { ChosenCloseMethod, EscalationMode, IncidentStatus } from "@ai-care/contracts";
import { loadConfig } from "@ai-care/shared";
import { describe, expect, it } from "vitest";
import { decideAction, type ActionDecision, type RecordableAction } from "./actions.policy.js";
import { computeAccess, type AccessConfig, type ActionFact } from "./incident-access.js";

// 조치 판단표 (명세 03 F-INC-03, 이슈 #108). 상태·조치·종료 수단·열람 판단의 조합마다 결과(상태·409·403·400)를 확인합니다. DB는 쓰지 않습니다.
// 시간은 설정 파일에서 읽고(코드에 숫자를 두지 않음), 시각은 기준 시각에서 분 단위로 옮겨 만듭니다.
const incident = loadConfig().incident;
const accessConfig: AccessConfig = {
  contactViewAfterCloseMin: incident.contact_view_after_close_min,
  contactViewExtendMin: incident.contact_view_extend_min,
  contactViewExtendMaxCount: incident.contact_view_extend_max_count,
  reopenWindowMin: incident.reopen_window_min,
};

const T0 = new Date("2026-12-08T05:00:00Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const me = randomUUID();
const other = randomUUID();
const fact = (userId: string, actionType: ActionFact["actionType"], minutes = 0): ActionFact => ({ userId, actionType, actedAt: at(minutes) });

interface Case {
  status: IncidentStatus;
  actionType: RecordableAction;
  closeMethod?: ChosenCloseMethod;
  /** 사건의 알림 방식. 생략하면 낙상 체인 */
  escalationMode?: EscalationMode;
  /** 이전 조치(끝난 사건) */
  prior?: ActionFact;
  /** 조치 시각에서 몇 분 뒤에 누르는지 */
  nowMin?: number;
}

function decide(c: Case): ActionDecision {
  const prior = c.prior ?? null;
  const closing = prior && (prior.actionType === "ON_SITE" || prior.actionType === "CALL_119") ? prior : null;
  const access = computeAccess(
    { now: at(c.nowMin ?? 0), status: c.status, viewerId: me, alertPriority: 1, closeAction: closing, latestAction: prior, contactViewUntil: null, extendCount: null, extendedBy: null },
    accessConfig,
  );
  return decideAction({ status: c.status, escalationMode: c.escalationMode ?? "CHAIN", actionType: c.actionType, closeMethod: c.closeMethod, access, latestAction: prior });
}

const accepted = (decision: ActionDecision) => {
  if (decision.kind !== "ACCEPT") throw new Error(`받아야 하는데 ${decision.kind}`);
  return decision;
};

describe("진행 중인 사건(1차·2차)", () => {
  it.each(["NOTIFYING_1ST", "NOTIFYING_2ND"] as const)("%s: 현장 대응은 RESOLVED, 오탐은 DISMISSED, 119 신고는 RESOLVED + 모의 119 접수", (status) => {
    expect(accepted(decide({ status, actionType: "ON_SITE", closeMethod: "VISIT" }))).toMatchObject({ nextStatus: "RESOLVED", closeMethod: "VISIT", recordsClose: true, isOverride: false, reportsEmergency: false, fillsFalseAlarmOutcome: false });
    expect(accepted(decide({ status, actionType: "FALSE_ALARM", closeMethod: "SCREEN_ONLY" }))).toMatchObject({ nextStatus: "DISMISSED", closeMethod: "SCREEN_ONLY", fillsFalseAlarmOutcome: true, reportsEmergency: false });
    expect(accepted(decide({ status, actionType: "CALL_119" }))).toMatchObject({ nextStatus: "RESOLVED", closeMethod: "CALL_119", reportsEmergency: true, fillsFalseAlarmOutcome: false });
  });

  it("현장 대응·오탐의 종료 수단은 셋 모두 받는다(회의의 순위 방문 > 전화는 종료 수단으로 맞춤)", () => {
    for (const closeMethod of ["SCREEN_ONLY", "PHONE", "VISIT"] as const) {
      expect(accepted(decide({ status: "NOTIFYING_1ST", actionType: "ON_SITE", closeMethod })).closeMethod).toBe(closeMethod);
      expect(accepted(decide({ status: "NOTIFYING_2ND", actionType: "FALSE_ALARM", closeMethod })).closeMethod).toBe(closeMethod);
    }
  });
});

describe("ESCALATED_119: 현장 대응과 오탐만 받고 둘 다 RESOLVED", () => {
  it("현장 대응과 오탐은 RESOLVED이고, 오탐이면 결과 분류 오탐을 미리 채운다. 119 접수는 다시 하지 않는다", () => {
    expect(accepted(decide({ status: "ESCALATED_119", actionType: "ON_SITE", closeMethod: "VISIT" }))).toMatchObject({ nextStatus: "RESOLVED", fillsFalseAlarmOutcome: false, reportsEmergency: false });
    expect(accepted(decide({ status: "ESCALATED_119", actionType: "FALSE_ALARM", closeMethod: "PHONE" }))).toMatchObject({ nextStatus: "RESOLVED", fillsFalseAlarmOutcome: true, reportsEmergency: false });
  });

  it("119 신고는 받지 않는다(403)", () => {
    expect(decide({ status: "ESCALATED_119", actionType: "CALL_119" })).toEqual({ kind: "NOT_ALLOWED" });
  });
});

describe("RECOVERY_PENDING: 확인하고 끝내기와 119 신고", () => {
  it("VISIT이면 현장 대응, PHONE·SCREEN_ONLY이면 오탐으로 받는다", () => {
    expect(accepted(decide({ status: "RECOVERY_PENDING", actionType: "ON_SITE", closeMethod: "VISIT" }))).toMatchObject({ nextStatus: "RESOLVED" });
    for (const closeMethod of ["PHONE", "SCREEN_ONLY"] as const) {
      expect(accepted(decide({ status: "RECOVERY_PENDING", actionType: "FALSE_ALARM", closeMethod }))).toMatchObject({ nextStatus: "DISMISSED", fillsFalseAlarmOutcome: true });
    }
  });

  it("규칙에 어긋난 조합은 400이다(VISIT인 오탐, PHONE·SCREEN_ONLY인 현장 대응)", () => {
    expect(decide({ status: "RECOVERY_PENDING", actionType: "FALSE_ALARM", closeMethod: "VISIT" }).kind).toBe("INVALID_CLOSE_METHOD");
    expect(decide({ status: "RECOVERY_PENDING", actionType: "ON_SITE", closeMethod: "PHONE" }).kind).toBe("INVALID_CLOSE_METHOD");
    expect(decide({ status: "RECOVERY_PENDING", actionType: "ON_SITE", closeMethod: "SCREEN_ONLY" }).kind).toBe("INVALID_CLOSE_METHOD");
  });

  it("119 신고는 받는다", () => {
    expect(accepted(decide({ status: "RECOVERY_PENDING", actionType: "CALL_119" }))).toMatchObject({ nextStatus: "RESOLVED", reportsEmergency: true });
  });
});

describe("끝난 사건: 조치의 우선순위 119 신고 > 현장 출동 > 오탐", () => {
  const onSiteBy = (userId: string) => fact(userId, "ON_SITE");

  it("대응 중(현장 대응으로 끝난 뒤 설정한 시간 안)에 119 신고를 누르면 조치가 119 신고로 바뀌고 모의 119 접수를 부른다", () => {
    const decision = accepted(decide({ status: "RESOLVED", actionType: "CALL_119", prior: onSiteBy(other), nowMin: accessConfig.contactViewAfterCloseMin - 1 }));
    expect(decision).toMatchObject({ nextStatus: "RESOLVED", closeMethod: "CALL_119", isOverride: true, recordsClose: false, reportsEmergency: true });
  });

  it("대응 중이어도 현장 대응·오탐은 낮은 쪽이라 409다. 이미 119 신고인 사건에 119 신고도 409다", () => {
    expect(decide({ status: "RESOLVED", actionType: "ON_SITE", closeMethod: "VISIT", prior: onSiteBy(other), nowMin: 5 })).toEqual({ kind: "ALREADY_CLOSED" });
    expect(decide({ status: "RESOLVED", actionType: "FALSE_ALARM", closeMethod: "PHONE", prior: onSiteBy(other), nowMin: 5 })).toEqual({ kind: "ALREADY_CLOSED" });
    expect(decide({ status: "RESOLVED", actionType: "CALL_119", prior: fact(other, "CALL_119"), nowMin: 5 })).toEqual({ kind: "ALREADY_CLOSED" });
  });

  it("대응 중 시간이 지나면 119 신고도 409다", () => {
    expect(decide({ status: "RESOLVED", actionType: "CALL_119", prior: onSiteBy(other), nowMin: accessConfig.contactViewAfterCloseMin })).toEqual({ kind: "ALREADY_CLOSED" });
  });

  it("조치한 본인도 대응 중에 119 신고로 바꿀 수 있다", () => {
    expect(accepted(decide({ status: "RESOLVED", actionType: "CALL_119", prior: onSiteBy(me), nowMin: 5 })).isOverride).toBe(true);
  });

  it("오탐으로 끝난 지 설정한 시간(10분) 안에 다른 담당자가 119 신고를 누르면 RESOLVED와 119 신고이고, 자동으로 채운 결과 분류는 비운다", () => {
    const decision = accepted(decide({ status: "DISMISSED", actionType: "CALL_119", prior: fact(other, "FALSE_ALARM"), nowMin: accessConfig.reopenWindowMin - 1 }));
    expect(decision).toMatchObject({ nextStatus: "RESOLVED", closeMethod: "CALL_119", isOverride: true, recordsClose: true, clearsFalseAlarmOutcome: true, reportsEmergency: true });
  });

  it("오탐으로 끝난 지 설정한 시간이 지나면 119 신고도 409다", () => {
    expect(decide({ status: "DISMISSED", actionType: "CALL_119", prior: fact(other, "FALSE_ALARM"), nowMin: accessConfig.reopenWindowMin + 1 })).toEqual({ kind: "ALREADY_CLOSED" });
    expect(decide({ status: "DISMISSED", actionType: "CALL_119", prior: fact(other, "FALSE_ALARM"), nowMin: accessConfig.reopenWindowMin })).toEqual({ kind: "ALREADY_CLOSED" });
  });

  it("오탐을 누른 본인은 열람 판단과 같이 뺀다(409). 오탐 조치 없이 DISMISSED가 된 사건(시스템이 끝냄)도 409다", () => {
    expect(decide({ status: "DISMISSED", actionType: "CALL_119", prior: fact(me, "FALSE_ALARM"), nowMin: 1 })).toEqual({ kind: "ALREADY_CLOSED" });
    expect(decide({ status: "DISMISSED", actionType: "CALL_119", nowMin: 1 })).toEqual({ kind: "ALREADY_CLOSED" });
  });

  it("오탐으로 끝난 사건에 현장 대응·오탐은 시간 안이어도 409다(낮은 쪽으로도 같은 순위로도 바뀌지 않음)", () => {
    expect(decide({ status: "DISMISSED", actionType: "ON_SITE", closeMethod: "VISIT", prior: fact(other, "FALSE_ALARM"), nowMin: 1 })).toEqual({ kind: "ALREADY_CLOSED" });
    expect(decide({ status: "DISMISSED", actionType: "FALSE_ALARM", closeMethod: "VISIT", prior: fact(other, "FALSE_ALARM"), nowMin: 1 })).toEqual({ kind: "ALREADY_CLOSED" });
  });

  it("119 신고 없이 RESOLVED가 된 사건(ESCALATED_119 뒤의 오탐 등)은 대응 중이 아니라 409다", () => {
    expect(decide({ status: "RESOLVED", actionType: "CALL_119", prior: fact(other, "FALSE_ALARM"), nowMin: 1 })).toEqual({ kind: "ALREADY_CLOSED" });
    expect(decide({ status: "RESOLVED", actionType: "ON_SITE", closeMethod: "VISIT", nowMin: 1 })).toEqual({ kind: "ALREADY_CLOSED" });
  });
});

describe("누움 확인 방식 사건의 조치 (F-INC-08)", () => {
  it.each(["NOTIFYING_1ST", "NOTIFYING_2ND"] as const)("%s: 낙상 체인으로 전환은 종료 수단 없이 받고 사건을 끝내지 않는다", (status) => {
    expect(decide({ status, escalationMode: "CONFIRM_ONLY", actionType: "ESCALATE_CHAIN" })).toEqual({ kind: "ESCALATE_CHAIN" });
  });

  it.each(["NOTIFYING_1ST", "NOTIFYING_2ND"] as const)("%s: 정상은 DISMISSED(화면만), 방문 필요는 RESOLVED(방문)", (status) => {
    expect(accepted(decide({ status, escalationMode: "CONFIRM_ONLY", actionType: "FALSE_ALARM", closeMethod: "SCREEN_ONLY" }))).toMatchObject({ nextStatus: "DISMISSED", closeMethod: "SCREEN_ONLY", recordsClose: true });
    expect(accepted(decide({ status, escalationMode: "CONFIRM_ONLY", actionType: "ON_SITE", closeMethod: "VISIT" }))).toMatchObject({ nextStatus: "RESOLVED", closeMethod: "VISIT", recordsClose: true });
  });

  it("이미 낙상 체인이거나 누움 확인 단계가 아니면 전환을 받지 않는다(403), 끝난 사건은 409", () => {
    expect(decide({ status: "NOTIFYING_1ST", escalationMode: "CHAIN", actionType: "ESCALATE_CHAIN" })).toEqual({ kind: "NOT_ALLOWED" });
    expect(decide({ status: "RECOVERY_PENDING", escalationMode: "CONFIRM_ONLY", actionType: "ESCALATE_CHAIN" })).toEqual({ kind: "NOT_ALLOWED" });
    expect(decide({ status: "ESCALATED_119", escalationMode: "CONFIRM_ONLY", actionType: "ESCALATE_CHAIN" })).toEqual({ kind: "NOT_ALLOWED" });
    expect(decide({ status: "RESOLVED", escalationMode: "CONFIRM_ONLY", actionType: "ESCALATE_CHAIN" })).toEqual({ kind: "ALREADY_CLOSED" });
    expect(decide({ status: "DISMISSED", escalationMode: "CONFIRM_ONLY", actionType: "ESCALATE_CHAIN" })).toEqual({ kind: "ALREADY_CLOSED" });
  });
});
