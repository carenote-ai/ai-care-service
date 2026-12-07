import { describe, expect, it } from "vitest";
import { assertWebRequest, buildClearRefreshCookie, buildRefreshCookie, parseCookies, parseWebOrigins, shouldMarkCookieSecure } from "./cookie.js";

describe("갱신 토큰 쿠키 (G-107)", () => {
  const expiresAt = new Date("2026-12-31T00:00:00.000Z");
  const now = new Date("2026-12-07T00:00:00.000Z");

  it("이름·HttpOnly·SameSite=Strict·Path가 명세대로이고, Secure는 요청에 따라 붙는다", () => {
    const secure = buildRefreshCookie("tok-value", expiresAt, { secure: true, now });
    expect(secure.startsWith("refresh_token=tok-value;")).toBe(true);
    expect(secure).toContain("Path=/api/v1/auth");
    expect(secure).toContain("HttpOnly");
    expect(secure).toContain("SameSite=Strict");
    expect(secure).toContain("Secure");
    expect(secure).toContain(`Max-Age=${(expiresAt.getTime() - now.getTime()) / 1000}`);
    const local = buildRefreshCookie("tok-value", expiresAt, { secure: false, now });
    expect(local).not.toContain("Secure");
    expect(local).toContain("HttpOnly");
  });

  it("지우는 쿠키는 같은 이름·경로에 Max-Age=0", () => {
    const cleared = buildClearRefreshCookie({ secure: true });
    expect(cleared).toContain("refresh_token=;");
    expect(cleared).toContain("Path=/api/v1/auth");
    expect(cleared).toContain("Max-Age=0");
  });

  it("Cookie 헤더를 읽고, 깨진 값과 중복은 안전하게 다룬다", () => {
    expect(parseCookies("a=1; refresh_token=abc%2Fdef; b=2")).toEqual({ a: "1", refresh_token: "abc/def", b: "2" });
    expect(parseCookies("refresh_token=first; refresh_token=second").refresh_token).toBe("first");
    expect(parseCookies("refresh_token=%E0%A4%A; x=1")).toEqual({ x: "1" });
    expect(parseCookies(undefined)).toEqual({});
    expect(parseCookies("novalue; =x")).toEqual({});
  });

  it("WEB_ORIGINS를 쉼표로 나누고 끝의 /를 뗀다. 없으면 빈 목록", () => {
    expect(parseWebOrigins("https://a.example.test/, http://localhost:5173 ,")).toEqual(["https://a.example.test", "http://localhost:5173"]);
    expect(parseWebOrigins(undefined)).toEqual([]);
    expect(parseWebOrigins("")).toEqual([]);
  });

  it("허용한 주소가 모두 로컬 http일 때만 Secure를 뗀다", () => {
    expect(shouldMarkCookieSecure(["http://localhost:5173", "http://127.0.0.1:3000"])).toBe(false);
    expect(shouldMarkCookieSecure(["http://localhost:5173", "https://app.example.test"])).toBe(true);
    expect(shouldMarkCookieSecure(["http://app.example.test"])).toBe(true);
    expect(shouldMarkCookieSecure([])).toBe(true);
  });

  it("고정 헤더나 Origin이 어긋나면 401 AUTH_TOKEN_INVALID", () => {
    const allowed = ["https://app.example.test"];
    const good = { "x-requested-with": "carenote-web", origin: "https://app.example.test" };
    expect(() => assertWebRequest(good, allowed)).not.toThrow();
    for (const headers of [
      {},
      { origin: "https://app.example.test" },
      { "x-requested-with": "carenote-web" },
      { "x-requested-with": "other", origin: "https://app.example.test" },
      { "x-requested-with": "carenote-web", origin: "https://evil.example.test" },
      { "x-requested-with": "carenote-web", origin: "null" },
    ]) {
      expect(() => assertWebRequest(headers, allowed)).toThrowError(expect.objectContaining({ code: "AUTH_TOKEN_INVALID", httpStatus: 401 }));
    }
    expect(() => assertWebRequest(good, [])).toThrowError(expect.objectContaining({ code: "AUTH_TOKEN_INVALID" }));
  });
});
