import { describe, expect, it } from "vitest";
import { trustPrivateProxies } from "./trust-proxy.js";

describe("trustPrivateProxies (#641)", () => {
  const trust = trustPrivateProxies(1);

  it("바로 앞의 사설망 주소(ALB)는 믿는다", () => {
    for (const address of ["10.0.1.5", "172.20.3.4", "192.168.0.10", "::ffff:10.0.1.5", "127.0.0.1"]) expect(trust(address, 0)).toBe(true);
  });

  it("바로 앞이 공인 주소이면 믿지 않는다(pod에 바로 붙은 연결)", () => {
    for (const address of ["203.0.113.10", "::ffff:203.0.113.10", "8.8.8.8"]) expect(trust(address, 0)).toBe(false);
  });

  it("단계 수를 넘으면 사설망 주소라도 믿지 않는다", () => {
    expect(trust("10.0.1.5", 1)).toBe(false);
  });

  it("주소가 아닌 값은 믿지 않는다", () => {
    expect(trust("not-an-ip", 0)).toBe(false);
  });
});
