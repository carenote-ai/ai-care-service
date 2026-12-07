import { describe, expect, it } from "vitest";
import { realtimeUrl } from "./bootstrap.js";

describe("realtimeUrl: API 주소에서 WebSocket 주소를 만든다(명세 06장 5)", () => {
  it("상대 주소는 지금 화면의 주소를 따라간다(https → wss)", () => {
    expect(realtimeUrl("/api/v1", { protocol: "https:", host: "app.example.test" })).toBe("wss://app.example.test/api/v1/realtime");
    expect(realtimeUrl("/api/v1", { protocol: "http:", host: "localhost:5173" })).toBe("ws://localhost:5173/api/v1/realtime");
  });
  it("절대 주소는 그 주소의 도메인을 쓴다", () => {
    expect(realtimeUrl("https://api.example.test/api/v1/", { protocol: "http:", host: "x" })).toBe("wss://api.example.test/api/v1/realtime");
  });
});
