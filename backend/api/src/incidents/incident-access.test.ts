import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@ai-care/shared";
import { computeAccess, extendedUntil, type AccessConfig, type AccessInput, type ActionFact } from "./incident-access.js";

// 시간·횟수는 설정 파일에서 읽습니다(코드에 숫자를 두지 않음). 시각은 기준 시각에서 분 단위로 옮겨 만듭니다.
const incident = loadConfig().incident;
const config: AccessConfig = {
  contactViewAfterCloseMin: incident.contact_view_after_close_min,
  contactViewExtendMin: incident.contact_view_extend_min,
  contactViewExtendMaxCount: incident.contact_view_extend_max_count,
  reopenWindowMin: incident.reopen_window_min,
};

const T0 = new Date("2026-12-08T05:00:00Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const actor = randomUUID();
const other = randomUUID();
const action = (userId: string, actionType: ActionFact["actionType"], minutes = 0): ActionFact => ({ userId, actionType, actedAt: at(minutes) });

function input(overrides: Partial<AccessInput> & { nowMin: number }): AccessInput {
  const { nowMin, ...rest } = overrides;
  return {
    now: at(nowMin),
    status: "RESOLVED",
    viewerId: actor,
    alertPriority: 1,
    closeAction: action(actor, "ON_SITE"),
    latestAction: action(actor, "ON_SITE"),
    contactViewUntil: null,
    extendCount: null,
    extendedBy: null,
    ...rest,
  };
}

describe("진행 중인 사건", () => {
  it("배정된 담당자는 모두 대응 화면과 주소를 받고, 조치는 1·2차만 할 수 있다", () => {
    for (const status of ["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING", "ESCALATED_119"] as const) {
      expect(computeAccess(input({ nowMin: 0, status, closeAction: null, latestAction: null, alertPriority: 2 }), config)).toMatchObject({ view: "RESPONSE", canSeeContact: true, canAct: true, contactViewUntil: null });
      expect(computeAccess(input({ nowMin: 0, status, closeAction: null, latestAction: null, alertPriority: null }), config)).toMatchObject({ view: "RESPONSE", canSeeContact: true, canAct: false });
    }
  });
});

describe("현장 대응·119로 끝난 사건 (대응 중)", () => {
  it.each(["ON_SITE", "CALL_119"] as const)("%s: 1·2차는 설정한 시간 안(59분)에는 대응 화면·주소·조치(119만)를 받고 contactViewUntil에 마지막 시각이 있다", (actionType) => {
    const facts = { closeAction: action(actor, actionType), latestAction: action(actor, actionType) };
    for (const viewerId of [actor, other]) {
      const result = computeAccess(input({ nowMin: config.contactViewAfterCloseMin - 1, viewerId, ...facts }), config);
      expect(result).toMatchObject({ view: "RESPONSE", canSeeContact: true, canAct: true });
      expect(result.contactViewUntil).toEqual(at(config.contactViewAfterCloseMin));
    }
  });

  it("끝나는 시각 이후(61분)에는 사건 기록이고 주소가 없으며 조치할 수 없다", () => {
    const result = computeAccess(input({ nowMin: config.contactViewAfterCloseMin + 1 }), config);
    expect(result).toEqual({ view: "RECORD", canAct: false, canSeeContact: false, contactViewUntil: null, canExtendContactView: false, call119Until: null, reopenUntil: null });
  });

  it("끝나는 시각 정각부터 닫힌다", () => {
    expect(computeAccess(input({ nowMin: config.contactViewAfterCloseMin }), config).view).toBe("RECORD");
  });

  it("1·2차가 아닌 배정 담당자는 끝난 직후에도 사건 기록이다", () => {
    expect(computeAccess(input({ nowMin: 1, viewerId: other, alertPriority: null }), config)).toMatchObject({ view: "RECORD", canSeeContact: false, canAct: false });
  });

  it("연장 버튼은 끝나기 10분 전부터 조치한 본인에게만 켜진다", () => {
    const end = config.contactViewAfterCloseMin;
    expect(computeAccess(input({ nowMin: end - 11 }), config).canExtendContactView).toBe(false);
    expect(computeAccess(input({ nowMin: end - 10 }), config).canExtendContactView).toBe(true);
    expect(computeAccess(input({ nowMin: end - 1 }), config).canExtendContactView).toBe(true);
    expect(computeAccess(input({ nowMin: end - 5, viewerId: other, alertPriority: 2 }), config).canExtendContactView).toBe(false);
  });

  it("조치한 본인이 연장하면 연장한 시각까지 본인에게만 열려 있고, 다른 1·2차는 처음 시각에서 닫힌다", () => {
    const end = config.contactViewAfterCloseMin;
    const extension = {
      contactViewUntil: at(end + config.contactViewExtendMin),
      extendCount: 1,
      extendedBy: actor,
    };
    const mine = computeAccess(input({ nowMin: end + 20, ...extension }), config);
    expect(mine).toMatchObject({ view: "RESPONSE", canSeeContact: true });
    expect(mine.contactViewUntil).toEqual(at(end + config.contactViewExtendMin));
    expect(computeAccess(input({ nowMin: end + 20, viewerId: other, alertPriority: 2, ...extension }), config)).toMatchObject({ view: "RECORD", canSeeContact: false });
    expect(computeAccess(input({ nowMin: end + config.contactViewExtendMin, ...extension }), config).view).toBe("RECORD");
  });

  it("연장 횟수를 모두 쓰면 더 켜지지 않는다", () => {
    const end = config.contactViewAfterCloseMin + config.contactViewExtendMin * (config.contactViewExtendMaxCount - 1);
    const used = {
      contactViewUntil: at(end),
      extendCount: config.contactViewExtendMaxCount - 1,
      extendedBy: actor,
    };
    expect(computeAccess(input({ nowMin: end - 5, ...used }), config).canExtendContactView).toBe(true);
    expect(computeAccess(input({ nowMin: end - 5, ...used, extendCount: config.contactViewExtendMaxCount }), config).canExtendContactView).toBe(false);
  });

  it("연장 시각이 처음 시각보다 이르면(조치 쪽이 이미 같은 값을 넣어 둔 경우) 처음 시각을 따른다", () => {
    const result = computeAccess(input({ nowMin: 5, contactViewUntil: at(30), extendedBy: actor, extendCount: 1 }), config);
    expect(result.contactViewUntil).toEqual(at(config.contactViewAfterCloseMin));
  });

  it("현장 대응·119 조치 없이 끝난 사건(회복 확인 등)은 사건 기록이다", () => {
    expect(computeAccess(input({ nowMin: 1, closeAction: null, latestAction: null }), config)).toMatchObject({ view: "RECORD", canSeeContact: false });
  });

  it("연장 시각 계산은 지금 끝나는 시각에 연장 시간을 더한다", () => {
    expect(extendedUntil(at(60), config)).toEqual(at(60 + config.contactViewExtendMin));
  });
});

describe("오탐으로 끝난 사건", () => {
  const falseAlarm = { status: "DISMISSED" as const, closeAction: null, latestAction: action(actor, "FALSE_ALARM") };

  it("바로 사건 기록이고 주소가 없다(조치한 본인도, 다른 1·2차도)", () => {
    for (const viewerId of [actor, other]) {
      const result = computeAccess(input({ nowMin: 0, viewerId, ...falseAlarm }), config);
      expect(result).toMatchObject({ view: "RECORD", canSeeContact: false, contactViewUntil: null, canExtendContactView: false });
    }
  });

  it("다른 1·2차는 reopen 시간 안에 119 신고를 할 수 있어 canAct가 참이고 call119Until이 있다", () => {
    const within = computeAccess(input({ nowMin: config.reopenWindowMin - 1, viewerId: other, alertPriority: 2, ...falseAlarm }), config);
    expect(within).toMatchObject({ canAct: true, view: "RECORD", canSeeContact: false });
    expect(within.call119Until).toEqual(at(config.reopenWindowMin));
    const after = computeAccess(input({ nowMin: config.reopenWindowMin + 1, viewerId: other, alertPriority: 2, ...falseAlarm }), config);
    expect(after).toMatchObject({ canAct: false, call119Until: null });
  });

  it("오탐을 누른 본인과 1·2차가 아닌 담당자에게는 119 신고 시각이 없다", () => {
    expect(computeAccess(input({ nowMin: 1, viewerId: actor, ...falseAlarm }), config).call119Until).toBeNull();
    expect(computeAccess(input({ nowMin: 1, viewerId: other, alertPriority: null, ...falseAlarm }), config)).toMatchObject({ canAct: false, call119Until: null });
  });

  it("오탐 취소(#179): 본인을 포함한 1·2차에게 reopen 시간 안에만 reopenUntil이 있고, 1·2차가 아닌 담당자에게는 없다", () => {
    const mine = computeAccess(input({ nowMin: config.reopenWindowMin - 1, viewerId: actor, ...falseAlarm }), config);
    expect(mine).toMatchObject({ canAct: false, call119Until: null, reopenUntil: at(config.reopenWindowMin) });
    const theirs = computeAccess(input({ nowMin: 1, viewerId: other, alertPriority: 2, ...falseAlarm }), config);
    expect(theirs.reopenUntil).toEqual(at(config.reopenWindowMin));
    expect(computeAccess(input({ nowMin: config.reopenWindowMin, viewerId: actor, ...falseAlarm }), config).reopenUntil).toBeNull();
    expect(computeAccess(input({ nowMin: 1, viewerId: other, alertPriority: null, ...falseAlarm }), config).reopenUntil).toBeNull();
  });

  it("오탐 취소로 이미 새 사건을 만든 사건은 reopenUntil·call119Until이 모두 없다", () => {
    for (const viewerId of [actor, other]) {
      const result = computeAccess(input({ nowMin: 1, viewerId, alertPriority: 2, ...falseAlarm, isReopened: true }), config);
      expect(result).toMatchObject({ canAct: false, call119Until: null, reopenUntil: null });
    }
  });
});
