import { describe, expect, it, vi } from "vitest";
import { createVersionGate } from "./versionGate.js";

const low = { currentVersion: "0.1.0", requiredVersion: "0.2.0", reason: null } as const;
const blocked = { currentVersion: "0.1.0", requiredVersion: "0.3.0", reason: "SECURITY_BLOCKED" } as const;

describe("버전 거절 보관", () => {
  it("처음엔 막히지 않았고, 거절을 알리면 값을 들고 듣는 쪽에 알린다", () => {
    const gate = createVersionGate();
    const listener = vi.fn();
    gate.subscribe(listener);
    expect(gate.get()).toBeNull();
    gate.report(low);
    expect(gate.get()).toEqual({ currentVersion: "0.1.0", requiredVersion: "0.2.0", securityBlocked: false });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("같은 내용은 다시 알리지 않는다", () => {
    const gate = createVersionGate();
    const listener = vi.fn();
    gate.subscribe(listener);
    gate.report(low);
    gate.report(low);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("보안 차단이 되면 올리고, 한 번 보안 차단이면 낮은 단계 응답으로 되돌리지 않는다", () => {
    const gate = createVersionGate();
    gate.report(low);
    gate.report(blocked);
    expect(gate.get()?.securityBlocked).toBe(true);
    gate.report(low);
    expect(gate.get()).toEqual({ currentVersion: "0.1.0", requiredVersion: "0.3.0", securityBlocked: true });
  });

  it("듣기를 풀면 알리지 않는다", () => {
    const gate = createVersionGate();
    const listener = vi.fn();
    gate.subscribe(listener)();
    gate.report(low);
    expect(listener).not.toHaveBeenCalled();
  });
});
