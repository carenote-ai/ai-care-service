import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createDeviceTokenVerifier, signDeviceToken } from "./device-token.js";

const secret = "test-only-secret-that-is-long-enough-000";
const claims = { deviceId: "0b8f8c3e-6a7d-4c1e-9a55-1f2e3d4c5b6a", tokenId: "tok-1" };

describe("기기 토큰 (중간발표 임시 형식)", () => {
  const verify = createDeviceTokenVerifier(secret);

  it("서명한 토큰을 풀면 기기 ID와 토큰 식별자가 나온다", () => {
    expect(verify(signDeviceToken(claims, secret))).toEqual(claims);
  });

  it("다른 키로 서명했거나 내용을 바꾸면 null", () => {
    expect(verify(signDeviceToken(claims, `${secret}-other`))).toBeNull();
    const [h, , s] = signDeviceToken(claims, secret).split(".");
    const forged = Buffer.from(JSON.stringify({ sub: "x", jti: "tok-1", typ: "DEVICE" })).toString("base64url");
    expect(verify(`${h}.${forged}.${s}`)).toBeNull();
  });

  it("사용자 토큰(typ USER)이나 다른 알고리즘은 기기 토큰으로 받지 않는다", () => {
    const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const sign = (h: string, p: string) => createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
    const userHeader = enc({ alg: "HS256", typ: "JWT" });
    const userPayload = enc({ sub: claims.deviceId, jti: "x", typ: "USER" });
    expect(verify(`${userHeader}.${userPayload}.${sign(userHeader, userPayload)}`)).toBeNull();
    const noneHeader = enc({ alg: "none", typ: "JWT" });
    const devicePayload = enc({ sub: claims.deviceId, jti: "x", typ: "DEVICE" });
    expect(verify(`${noneHeader}.${devicePayload}.${sign(noneHeader, devicePayload)}`)).toBeNull();
  });

  it("모양이 틀린 값은 null", () => {
    expect(verify("")).toBeNull();
    expect(verify("a.b")).toBeNull();
    expect(verify("a.b.c")).toBeNull();
  });

  it("키가 없으면 모든 토큰을 거부한다", () => {
    expect(createDeviceTokenVerifier(undefined)(signDeviceToken(claims, secret))).toBeNull();
  });
});
