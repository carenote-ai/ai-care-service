import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { notifications } from "../db/schema/index.js";
import type { DbExecutor } from "../queue/outbox.js";

// 알림 1건 전용 확인 토큰 `ackToken` (명세 03 F-NTF-03 2번, 06장 3-3·6, 부록 B 163번, 이슈 #126).
// - 형식: `{알림 ID}.{서명}`. 서명은 서명 키와 알림 ID로 만든 HMAC-SHA256(base64url)입니다. 알림 ID는 푸시에 이미 실리는 값이라 비밀이 아닙니다.
// - 서버는 토큰 원문을 저장하지 않고 SHA-256 해시만 `notifications.ack_token_hash`에 저장합니다. 같은 알림은 항상 같은 토큰이 나오므로
//   발송 워커가 푸시를 보낼 때 다시 만들어 싣고, API는 받은 토큰의 해시를 저장된 해시와 견줍니다.
// - 이 토큰으로는 그 알림의 `DELIVERED` 보고와 그 사건의 긴급 띠 조회만 할 수 있습니다. 토큰 값은 로그·오류·응답에 쓰지 않습니다.
// 서명 키는 로그인 서명 키(`AUTH_JWT_SECRET`)와 같은 비밀값에서 용도 문자열로 갈라 씁니다(두 용도의 서명이 서로 통하지 않게).

const KEY_PURPOSE = "ack-token:v1";
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const signingKey = (secret: string): Buffer => createHmac("sha256", secret).update(KEY_PURPOSE).digest();

const signatureOf = (secret: string, notificationId: string): string => createHmac("sha256", signingKey(secret)).update(notificationId).digest("base64url");

/** 토큰 원문의 해시(저장하는 값). */
export function hashAckToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** 알림 1건의 `ackToken`을 만듭니다. 같은 알림과 같은 키면 같은 값입니다. */
export function deriveAckToken(secret: string, notificationId: string): string {
  return `${notificationId}.${signatureOf(secret, notificationId)}`;
}

export type AckTokenCheck = { ok: true; notificationId: string } | { ok: false };

/**
 * 토큰의 모양과 서명을 확인하고 알림 ID를 꺼냅니다. DB의 저장된 해시와 견주는 일은 `matchesStoredAckTokenHash`가 합니다.
 * 모양이 틀리거나 서명이 맞지 않으면 이유를 구분하지 않고 실패만 돌려줍니다.
 */
export function openAckToken(secret: string, token: string): AckTokenCheck {
  const dot = token.indexOf(".");
  if (dot <= 0 || token.length > 120) {
    return { ok: false };
  }
  const notificationId = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  if (!z.uuid().safeParse(notificationId).success || !SIGNATURE_PATTERN.test(signature)) {
    return { ok: false };
  }
  const expected = Buffer.from(signatureOf(secret, notificationId));
  const actual = Buffer.from(signature);
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? { ok: true, notificationId } : { ok: false };
}

/** 받은 토큰의 해시가 저장된 해시와 같은지(시간을 일정하게 견줍니다). 저장된 해시가 없으면 거짓입니다. */
export function matchesStoredAckTokenHash(token: string, storedHash: string | null): boolean {
  if (storedHash === null) {
    return false;
  }
  const actual = Buffer.from(hashAckToken(token));
  const stored = Buffer.from(storedHash);
  return actual.length === stored.length && timingSafeEqual(actual, stored);
}

/**
 * 알림의 `ackToken`을 만들고 해시를 저장합니다(이미 저장돼 있으면 그대로 둡니다). 푸시를 보내기 직전에 부릅니다.
 * 앱은 푸시를 받은 뒤에야 토큰을 쓰므로, 해시는 발송기를 부르기 전에 저장돼 있어야 합니다.
 */
export async function issueAckToken(db: Pick<DbExecutor, "update">, secret: string, notificationId: string): Promise<string> {
  const token = deriveAckToken(secret, notificationId);
  await db
    .update(notifications)
    .set({ ackTokenHash: hashAckToken(token) })
    .where(and(eq(notifications.id, notificationId), isNull(notifications.ackTokenHash)));
  return token;
}
