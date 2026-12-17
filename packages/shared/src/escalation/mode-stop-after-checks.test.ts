import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../logger.js";
import { withModeStopAfterChecks } from "./emergency-registry.js";
import type { EscalationPhaseHandler } from "./phase-registry.js";

// 닫은 뒤 확인·출동 확인이 끝난 뒤 사건 모드를 끄는 호출(F-INC-07 1번, #135). DB 없이 감싸개만 봅니다.

const logger = createLogger({ service: "test", write: () => undefined });
const incidentOf = (extra: Record<string, unknown> = {}) => ({ id: "incident-1", traceId: "trace-1", status: "DISMISSED", callHoldReason: null, ...extra });
const inputOf = (extra: Record<string, unknown> = {}) => ({ incident: incidentOf(extra), ctx: {}, now: new Date() }) as never;
const advanced = (afterCommit?: () => Promise<void>): EscalationPhaseHandler => async () => ({ kind: "ADVANCED", change: {} as never, ...(afterCommit ? { afterCommit } : {}) });

describe("확인이 끝난 뒤 사건 모드 중지 확인", () => {
  it("닫은 뒤 확인이 사건을 바꾸면 커밋 뒤 일에서 한 번 부르고, 원래 커밋 뒤 일도 먼저 한다", async () => {
    const order: string[] = [];
    const stop = vi.fn(async () => void order.push("stop"));
    const registry = withModeStopAfterChecks({ CLOSE_CHECK: advanced(async () => void order.push("original")) }, { stopIncidentModeIfDone: stop, logger });

    const result = await registry.CLOSE_CHECK!(inputOf());
    expect(stop).not.toHaveBeenCalled();
    expect(result.kind).toBe("ADVANCED");
    if (result.kind === "ADVANCED") {
      await result.afterCommit!();
    }

    expect(order).toEqual(["original", "stop"]);
    expect(stop).toHaveBeenCalledWith({ incidentId: "incident-1", traceId: "trace-1" });
  });

  it("처리기가 아무것도 바꾸지 않았으면(이미 다른 처리가 끝냄) 부르지 않는다", async () => {
    const stop = vi.fn(async () => undefined);
    const registry = withModeStopAfterChecks({ DISPATCH_CHECK: async () => ({ kind: "NO_CHANGE", reason: "ALREADY_CHANGED" }) }, { stopIncidentModeIfDone: stop, logger });

    expect(await registry.DISPATCH_CHECK!(inputOf({ status: "RESOLVED" }))).toEqual({ kind: "NO_CHANGE", reason: "ALREADY_CHANGED" });
    expect(stop).not.toHaveBeenCalled();
  });

  it("재확인은 출동 확인 끝의 재확인(RESOLVED, DISPATCH_NO_REPLY)일 때만 부르고 일반 재확인은 건드리지 않는다", async () => {
    const stop = vi.fn(async () => undefined);
    const registry = withModeStopAfterChecks({ RECHECK: advanced() }, { stopIncidentModeIfDone: stop, logger });

    const normal = await registry.RECHECK!(inputOf({ status: "NOTIFYING_2ND" }));
    expect(normal.kind === "ADVANCED" && normal.afterCommit).toBeFalsy();

    const dispatch = await registry.RECHECK!(inputOf({ status: "RESOLVED", callHoldReason: "DISPATCH_NO_REPLY" }));
    expect(dispatch.kind === "ADVANCED" && typeof dispatch.afterCommit).toBe("function");
    if (dispatch.kind === "ADVANCED") {
      await dispatch.afterCommit!();
    }
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("중지 확인이 던져도 처리 결과는 그대로이고 오류만 로그에 남는다", async () => {
    const lines: string[] = [];
    const log = createLogger({ service: "test", write: (line: string) => void lines.push(line) });
    const registry = withModeStopAfterChecks({ CLOSE_CHECK: advanced() }, { stopIncidentModeIfDone: async () => Promise.reject(new Error("redis down")), logger: log });

    const result = await registry.CLOSE_CHECK!(inputOf());
    if (result.kind === "ADVANCED") {
      await expect(result.afterCommit!()).resolves.toBeUndefined();
    }
    expect(lines.join("\n")).toContain("사건 모드 중지 확인 실패");
    expect(lines.join("\n")).not.toContain("redis down");
  });

  it("다른 단계의 처리기는 그대로 둔다", () => {
    const handler = advanced();
    const registry = withModeStopAfterChecks({ CLOSE_CHECK: advanced(), STEP_TIMEOUT: handler } as never, { stopIncidentModeIfDone: async () => undefined, logger });
    expect((registry as Record<string, unknown>).STEP_TIMEOUT).toBe(handler);
  });
});
