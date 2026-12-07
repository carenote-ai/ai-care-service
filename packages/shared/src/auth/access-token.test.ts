import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { issueAccessToken, verifyAccessToken } from "./access-token.js";

// 시간은 설정 파일의 값을 읽어 기대값을 계산합니다(#150 결정).
const TTL_MIN = loadConfig().auth.access_token_ttl_min;
const SECRET = randomBytes(24).toString("hex");
const userId = randomUUID();
const T0 = new Date("2026-12-07T00:00:00.000Z");
const at = (offsetMs: number) => () => new Date(T0.getTime() + offsetMs);

function decodePayload(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
}

describe("접근 토큰 (G-108)", () => {
  it("내용은 sub·role·typ·exp뿐이고 이름·전화번호가 없다", () => {
    const { token, expiresAt } = issueAccessToken({ userId, role: "CARE_WORKER" }, { secret: SECRET, ttlMin: TTL_MIN, now: at(0) });
    const payload = decodePayload(token);
    expect(Object.keys(payload).sort()).toEqual(["exp", "role", "sub", "typ"]);
    expect(payload).toMatchObject({ sub: userId, role: "CARE_WORKER", typ: "USER" });
    expect(payload.exp).toBe(Math.floor((T0.getTime() + TTL_MIN * 60_000) / 1000));
    expect(expiresAt.getTime()).toBe(T0.getTime() + TTL_MIN * 60_000);
  });

  it("유효시간 안에서는 내용을 돌려주고, 시간이 지나면 EXPIRED", () => {
    const { token } = issueAccessToken({ userId, role: "GUARDIAN" }, { secret: SECRET, ttlMin: TTL_MIN, now: at(0) });
    const inside = verifyAccessToken(token, { secret: SECRET, now: at(TTL_MIN * 60_000 - 1000) });
    expect(inside).toMatchObject({ ok: true, claims: { userId, role: "GUARDIAN" } });
    expect(verifyAccessToken(token, { secret: SECRET, now: at(TTL_MIN * 60_000) })).toEqual({ ok: false, reason: "EXPIRED" });
  });

  it("다른 키로 서명했거나 키가 없으면 INVALID (만료돼도 EXPIRED가 아님)", () => {
    const { token } = issueAccessToken({ userId, role: "ADMIN" }, { secret: SECRET, ttlMin: TTL_MIN, now: at(0) });
    const later = at(TTL_MIN * 60_000 * 2);
    expect(verifyAccessToken(token, { secret: "other-secret", now: later })).toEqual({ ok: false, reason: "INVALID" });
    expect(verifyAccessToken(token, { secret: undefined, now: later })).toEqual({ ok: false, reason: "INVALID" });
  });

  it("내용을 바꾸면 INVALID", () => {
    const { token } = issueAccessToken({ userId, role: "GUARDIAN" }, { secret: SECRET, ttlMin: TTL_MIN, now: at(0) });
    const [h, , s] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ sub: userId, role: "ADMIN", typ: "USER", exp: 9_999_999_999 })).toString("base64url");
    expect(verifyAccessToken(`${h}.${forged}.${s}`, { secret: SECRET, now: at(0) })).toEqual({ ok: false, reason: "INVALID" });
  });

  it("alg가 none이거나 형식이 틀리면 INVALID", () => {
    const none = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({ sub: userId, role: "ADMIN", typ: "USER", exp: 9_999_999_999 })).toString("base64url")}.`;
    for (const bad of [none, "", "a.b", "a.b.c.d", "not-a-token"]) {
      expect(verifyAccessToken(bad, { secret: SECRET, now: at(0) })).toEqual({ ok: false, reason: "INVALID" });
    }
  });

  it("기기 토큰(typ DEVICE)은 사용자 토큰으로 인정하지 않는다", async () => {
    const { createHmac } = await import("node:crypto");
    const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const input = `${enc({ alg: "HS256", typ: "JWT" })}.${enc({ sub: userId, jti: randomUUID(), typ: "DEVICE" })}`;
    const device = `${input}.${createHmac("sha256", SECRET).update(input).digest("base64url")}`;
    expect(verifyAccessToken(device, { secret: SECRET, now: at(0) })).toEqual({ ok: false, reason: "INVALID" });
  });

  it("sub가 UUID가 아니거나 role이 목록에 없으면 INVALID", async () => {
    const { createHmac } = await import("node:crypto");
    const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const make = (payload: object) => {
      const input = `${enc({ alg: "HS256", typ: "JWT" })}.${enc(payload)}`;
      return `${input}.${createHmac("sha256", SECRET).update(input).digest("base64url")}`;
    };
    const exp = Math.floor(T0.getTime() / 1000) + 600;
    expect(verifyAccessToken(make({ sub: "not-uuid", role: "ADMIN", typ: "USER", exp }), { secret: SECRET, now: at(0) }).ok).toBe(false);
    expect(verifyAccessToken(make({ sub: userId, role: "ROOT", typ: "USER", exp }), { secret: SECRET, now: at(0) }).ok).toBe(false);
    expect(verifyAccessToken(make({ sub: userId, role: "ADMIN", typ: "USER" }), { secret: SECRET, now: at(0) }).ok).toBe(false);
  });

  it("키가 없거나 유효시간이 정수가 아니면 만들지 않는다", () => {
    expect(() => issueAccessToken({ userId, role: "ADMIN" }, { secret: "", ttlMin: TTL_MIN })).toThrow();
    expect(() => issueAccessToken({ userId, role: "ADMIN" }, { secret: SECRET, ttlMin: 0 })).toThrow();
    expect(() => issueAccessToken({ userId, role: "ADMIN" }, { secret: SECRET, ttlMin: 1.5 })).toThrow();
  });
});
