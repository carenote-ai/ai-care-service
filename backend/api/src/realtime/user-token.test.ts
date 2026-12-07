import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createUserTokenVerifier, signUserToken } from "./user-token.js";

const secret = randomBytes(24).toString("hex");
const userId = randomUUID();

describe("사용자 접근 토큰 검증 (임시 구현)", () => {
  const verify = createUserTokenVerifier(secret);

  it("서명이 맞는 USER 토큰의 사용자·역할·만료 시각을 돌려준다", () => {
    const expiresAt = new Date("2026-12-08T10:00:00Z");
    expect(verify(signUserToken({ userId, role: "CARE_WORKER", expiresAt }, secret))).toEqual({ userId, role: "CARE_WORKER", expiresAt });
  });

  it("서명 키가 다르거나 잘리거나 고쳐진 토큰은 거부한다", () => {
    const token = signUserToken({ userId, role: "GUARDIAN", expiresAt: new Date() }, secret);
    expect(verify(signUserToken({ userId, role: "GUARDIAN", expiresAt: new Date() }, "other-secret"))).toBeNull();
    expect(verify(token.slice(0, -2))).toBeNull();
    expect(verify("a.b")).toBeNull();
    const [h, p, s] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ sub: userId, role: "ADMIN", typ: "USER", exp: 9_999_999_999 })).toString("base64url");
    expect(verify(`${h}.${forged}.${s}`)).toBeNull();
    expect(p).toBeTruthy();
  });

  it("키가 없으면 모두 거부한다", () => {
    expect(createUserTokenVerifier(undefined)(signUserToken({ userId, role: "ADMIN", expiresAt: new Date() }, secret))).toBeNull();
  });
});
