import { describe, expect, it, vi } from "vitest";
import { realtimeUrl, takeLaunchTap } from "./bootstrap.js";

describe("realtimeUrl: API 주소에서 WebSocket 주소를 만든다(명세 06장 5)", () => {
  it("상대 주소는 지금 화면의 주소를 따라간다(https → wss)", () => {
    expect(realtimeUrl("/api/v1", { protocol: "https:", host: "app.example.test" })).toBe("wss://app.example.test/api/v1/realtime");
    expect(realtimeUrl("/api/v1", { protocol: "http:", host: "localhost:5173" })).toBe("ws://localhost:5173/api/v1/realtime");
  });
  it("절대 주소는 그 주소의 도메인을 쓴다", () => {
    expect(realtimeUrl("https://api.example.test/api/v1/", { protocol: "http:", host: "x" })).toBe("wss://api.example.test/api/v1/realtime");
  });
});

describe("takeLaunchTap", () => {
  const id = "55555555-5555-4555-8555-555555555555";
  const notification = "44444444-4444-4444-8444-444444444444";

  it("쿼리의 알림 누름을 꺼내고 쿼리를 지운다", () => {
    const replaceState = vi.fn();
    const tap = takeLaunchTap({ search: `?tapNotificationId=${notification}&tapIncidentId=${id}`, pathname: "/", hash: "" }, { replaceState });
    expect(tap).toEqual({ notificationId: notification, incidentId: id });
    expect(replaceState).toHaveBeenCalledWith(null, "", "/");
  });

  it("쿼리가 없으면 아무것도 하지 않는다", () => {
    const replaceState = vi.fn();
    expect(takeLaunchTap({ search: "", pathname: "/", hash: "" }, { replaceState })).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();
  });
});
