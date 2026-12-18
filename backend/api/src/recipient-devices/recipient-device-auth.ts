import { appErrorOf } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { FastifyRequest } from "fastify";
import type { RecipientPhone } from "../help-requests/help-requests.service.js";
import { findRecipientDeviceByToken, touchLastSeen } from "./recipient-devices.repository.js";
import { verifyRecipientDeviceToken } from "./recipient-device-token.js";

// 대상자 폰 토큰 확인 (명세 02 F-AUTH-11, 이슈 #169). 요청마다 DB의 `revoked_at`을 봅니다.
// 끊긴 폰은 401 `DEVICE_TOKEN_REVOKED`이고 앱은 `RC-001`로 돌아갑니다. 서명이 틀리거나 모르는 폰이면 401 `AUTH_TOKEN_INVALID`입니다.

export interface RecipientDeviceAuthDeps {
  db: NodePgDatabase<typeof schema>;
  jwtSecret: string;
}

export function bearerTokenOf(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  const match = typeof header === "string" ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  return match?.[1] ?? null;
}

/**
 * 토큰이 대상자 폰 토큰이면 폰을 확인해 돌려줍니다. 대상자 폰 토큰이 아니면(사용자 토큰 등) null입니다.
 * 대상자 폰 토큰인데 DB에 없거나 토큰 식별자가 다르면 401 `AUTH_TOKEN_INVALID`, 끊겼으면 401 `DEVICE_TOKEN_REVOKED`를 던집니다.
 */
export async function authenticateRecipientDevice(deps: RecipientDeviceAuthDeps, token: string): Promise<RecipientPhone | null> {
  const claims = verifyRecipientDeviceToken(token, deps.jwtSecret);
  if (!claims) {
    return null;
  }
  const row = await findRecipientDeviceByToken(deps.db, claims.recipientDeviceId);
  if (!row || row.tokenId !== claims.tokenId || row.isRecipientDeleted) {
    throw appErrorOf("AUTH_TOKEN_INVALID");
  }
  if (row.revokedAt !== null) {
    throw appErrorOf("DEVICE_TOKEN_REVOKED");
  }
  await touchLastSeen(deps.db, row.id);
  return { recipientDeviceId: row.id, recipientId: row.recipientId };
}

/** 도움 요청 API(#170)가 쓰는 확인 함수. 모르는 토큰이면 null(라우터가 401 `AUTH_TOKEN_INVALID`로 바꿉니다). */
export function createRecipientDeviceVerifier(deps: RecipientDeviceAuthDeps) {
  return async (request: FastifyRequest): Promise<RecipientPhone | null> => {
    const token = bearerTokenOf(request);
    return token === null ? null : authenticateRecipientDevice(deps, token);
  };
}
