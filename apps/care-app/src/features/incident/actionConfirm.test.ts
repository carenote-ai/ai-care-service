// 이슈 #132: 조치 확인 창이 서버에 보낼 값(요청 ID, 종료 수단, 조치 종류)을 정하는 함수들.
import { ActionRequest } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { ACTION_MEMO_MAX_LENGTH } from "../../api/index.js";
import { actionTypeFor, buildActionRequest, canConfirm, needsCloseMethod, newRequestId, type ConfirmDraft } from "./actionConfirm.js";

const draft = (overrides: Partial<ConfirmDraft> = {}): ConfirmDraft => ({ key: "ON_SITE", requestId: "req-1", closeMethod: null, memo: "", ...overrides });

describe("종료 수단이 필요한 조치", () => {
  it("현장 대응·오탐·확인하고 끝내기는 종료 수단이 필요하고, 119 신고는 필요 없다", () => {
    expect(needsCloseMethod("ON_SITE")).toBe(true);
    expect(needsCloseMethod("FALSE_ALARM")).toBe(true);
    expect(needsCloseMethod("CLOSE_RECOVERY")).toBe(true);
    expect(needsCloseMethod("FINISH_HELP")).toBe(true);
    expect(needsCloseMethod("CALL_119")).toBe(false);
  });

  it("종료 수단을 고르기 전에는 확인할 수 없고, 119 신고는 고르지 않아도 확인할 수 있다", () => {
    expect(canConfirm("ON_SITE", null)).toBe(false);
    expect(canConfirm("FALSE_ALARM", null)).toBe(false);
    expect(canConfirm("CLOSE_RECOVERY", null)).toBe(false);
    expect(canConfirm("FINISH_HELP", null)).toBe(false);
    expect(canConfirm("ON_SITE", "PHONE")).toBe(true);
    expect(canConfirm("CALL_119", null)).toBe(true);
  });
});

describe("조치 종류(확인하고 끝내기는 종료 수단으로 정함, G-62)", () => {
  it("현장 대응·오탐·119 신고는 누른 버튼의 조치 그대로다", () => {
    expect(actionTypeFor("ON_SITE", "PHONE")).toBe("ON_SITE");
    expect(actionTypeFor("FALSE_ALARM", "VISIT")).toBe("FALSE_ALARM");
    expect(actionTypeFor("CALL_119", null)).toBe("CALL_119");
  });

  it("확인하고 끝내기: 방문이면 현장 대응, 전화·화면만 보고이면 오탐으로 보낸다", () => {
    expect(actionTypeFor("CLOSE_RECOVERY", "VISIT")).toBe("ON_SITE");
    expect(actionTypeFor("CLOSE_RECOVERY", "PHONE")).toBe("FALSE_ALARM");
    expect(actionTypeFor("CLOSE_RECOVERY", "SCREEN_ONLY")).toBe("FALSE_ALARM");
    expect(actionTypeFor("FINISH_HELP", "VISIT")).toBe("ON_SITE");
    expect(actionTypeFor("FINISH_HELP", "PHONE")).toBe("FALSE_ALARM");
    expect(actionTypeFor("FINISH_HELP", "SCREEN_ONLY")).toBe("FALSE_ALARM");
  });
});

describe("조치 요청", () => {
  it("요청 ID와 조치 종류와 종료 수단을 싣는다", () => {
    expect(buildActionRequest(draft({ closeMethod: "VISIT" }))).toEqual({ clientRequestId: "req-1", actionType: "ON_SITE", closeMethod: "VISIT" });
  });

  it("119 신고에는 종료 수단을 싣지 않는다(서버가 정함)", () => {
    expect(buildActionRequest(draft({ key: "CALL_119", closeMethod: "PHONE" }))).toEqual({ clientRequestId: "req-1", actionType: "CALL_119" });
  });

  it("메모는 앞뒤 공백을 떼고, 비면 싣지 않고, 200자까지만 싣는다", () => {
    expect(buildActionRequest(draft({ closeMethod: "PHONE", memo: "  통화함  " })).memo).toBe("통화함");
    expect("memo" in buildActionRequest(draft({ closeMethod: "PHONE", memo: "   " }))).toBe(false);
    expect(buildActionRequest(draft({ closeMethod: "PHONE", memo: "가".repeat(ACTION_MEMO_MAX_LENGTH + 30) })).memo).toHaveLength(ACTION_MEMO_MAX_LENGTH);
  });

  it("모든 버튼·종료 수단 조합이 만든 요청은 contracts의 ActionRequest 스키마를 통과한다(서버가 받는 모양)", () => {
    for (const key of ["ON_SITE", "FALSE_ALARM", "CALL_119", "CLOSE_RECOVERY", "FINISH_HELP"] as const) {
      for (const closeMethod of [null, "SCREEN_ONLY", "PHONE", "VISIT"] as const) {
        if (!canConfirm(key, closeMethod)) continue;
        const request = buildActionRequest(draft({ key, closeMethod, requestId: newRequestId(), memo: "가".repeat(ACTION_MEMO_MAX_LENGTH + 5) }));
        expect(ActionRequest.safeParse(request).error?.issues ?? [], `${key}+${closeMethod}`).toEqual([]);
      }
    }
  });

  it("같은 초안은 몇 번을 만들어도 요청 ID가 같다(재시도는 같은 값)", () => {
    const d = draft({ closeMethod: "PHONE" });
    expect(buildActionRequest(d).clientRequestId).toBe(buildActionRequest(d).clientRequestId);
  });
});

describe("요청 ID", () => {
  it("UUID 모양이고 부를 때마다 다르다", () => {
    const a = newRequestId();
    const b = newRequestId();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a).not.toBe(b);
  });

  it("crypto.randomUUID가 없는 환경에서도 UUID 모양으로 만든다", () => {
    const original = globalThis.crypto.randomUUID;
    Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true });
    try {
      expect(newRequestId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    } finally {
      Object.defineProperty(globalThis.crypto, "randomUUID", { value: original, configurable: true });
    }
  });
});
