import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { deriveAckToken, hashAckToken, matchesStoredAckTokenHash, openAckToken } from "./ack-token.js";

const SECRET = "test-only-secret-for-ack-token-0123456789";

describe("ackToken (알림 1건 전용 확인 토큰)", () => {
  it("같은 알림과 같은 키면 같은 토큰이고, 알림이 다르면 토큰이 다르다", () => {
    const a = randomUUID();
    const b = randomUUID();
    expect(deriveAckToken(SECRET, a)).toBe(deriveAckToken(SECRET, a));
    expect(deriveAckToken(SECRET, a)).not.toBe(deriveAckToken(SECRET, b));
  });

  it("토큰을 열면 그 알림 ID가 나온다", () => {
    const id = randomUUID();
    expect(openAckToken(SECRET, deriveAckToken(SECRET, id))).toEqual({ ok: true, notificationId: id });
  });

  it("다른 키로 만든 토큰, 다른 알림 ID를 붙인 토큰, 모양이 틀린 토큰은 열리지 않는다", () => {
    const a = randomUUID();
    const b = randomUUID();
    const token = deriveAckToken(SECRET, a);
    const signature = token.slice(token.indexOf(".") + 1);
    expect(openAckToken("another-secret", token)).toEqual({ ok: false });
    expect(openAckToken(SECRET, `${b}.${signature}`)).toEqual({ ok: false });
    for (const bad of ["", ".", "abc", `${a}.`, `${a}.짧음`, `${a}.${signature}x`, `not-a-uuid.${signature}`, "k3-test"]) {
      expect(openAckToken(SECRET, bad)).toEqual({ ok: false });
    }
  });

  it("저장하는 값은 원문이 아니라 해시이고, 저장된 해시와 견줄 수 있다", () => {
    const token = deriveAckToken(SECRET, randomUUID());
    const hash = hashAckToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token);
    expect(matchesStoredAckTokenHash(token, hash)).toBe(true);
    expect(matchesStoredAckTokenHash(deriveAckToken(SECRET, randomUUID()), hash)).toBe(false);
    expect(matchesStoredAckTokenHash(token, null)).toBe(false);
  });
});
