import type { Role, UserStatus } from "@ai-care/contracts";
import { appErrorOf, verifyAccessToken } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { FastifyRequest } from "fastify";
import type { RecipientPhone } from "../help-requests/help-requests.service.js";
import { authenticateRecipientDevice } from "../recipient-devices/recipient-device-auth.js";
import { findAccount } from "./auth.repository.js";

// 요청마다 하는 인증과 권한 검사 (이슈 #82, 명세 01장 7 S14, 02 F-AUTH-04·05).
// 접근 토큰을 풀어도 역할·상태는 토큰이 아니라 DB의 현재 값으로 정합니다. 라우터의 이 검사만으로 끝내지 않고,
// 대상자 관련 API는 서비스 계층에서 `assertRecipientAccess`(assignment.ts)도 부릅니다.

/** 라우트가 요구하는 조건 */
export interface RouteAccess {
  /** 이 역할만 허용합니다. 비우면 로그인한 모든 역할입니다. */
  roles?: readonly Role[];
  /**
   * `ACTIVE`가 아니어도 되는 경로 표시. `PENDING`·`REJECTED` 계정도 부를 수 있어야 하는 경로
   * (`GET /users/me`, `POST /auth/tokens`, `DELETE /auth/sessions/current`, `POST /push-tokens`·`PATCH`·`DELETE /push-tokens/{pushTokenId}`, `POST /users/me/reapplication`, `GET /agencies`)에 붙입니다.
   * 표시가 없으면 `PENDING`·`REJECTED`는 403 `AUTH_ACCOUNT_NOT_ACTIVE`입니다. `SUSPENDED`·삭제된 계정은 표시와 상관없이 거절합니다.
   */
  allowInactive?: boolean;
}

/** 요청을 보낸 사용자. 토큰이 아니라 DB에서 읽은 현재 값입니다. */
export interface AuthUser {
  userId: string;
  role: Role;
  status: UserStatus;
  mustChangePassword: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    /** `createAccessGuard`를 거친 경로에서만 채워집니다. 대상자 폰 토큰이면 비어 있고 `recipientPhone`이 채워집니다. */
    authUser?: AuthUser;
    /** 대상자 폰 토큰으로 확인한 폰. 경로가 `roles`에 `RECIPIENT`를 넣었을 때만 채워집니다. */
    recipientPhone?: RecipientPhone;
  }
}

/**
 * 계정과 라우트 조건을 견줍니다. 순서: 삭제·정지 → 승인 상태 → 역할.
 * (역할이 토큰과 다른 경우는 토큰을 가진 쪽(`createAccessGuard`)에서 401로 먼저 걸러냅니다.)
 */
export function checkAccess(account: { role: Role; status: UserStatus; deletedAt?: Date | null }, access: RouteAccess = {}): void {
  if (account.deletedAt != null || account.status === "SUSPENDED") {
    throw appErrorOf("AUTH_ACCOUNT_NOT_ACTIVE");
  }
  if (account.status !== "ACTIVE" && access.allowInactive !== true) {
    throw appErrorOf("AUTH_ACCOUNT_NOT_ACTIVE");
  }
  if (access.roles !== undefined && !access.roles.includes(account.role)) {
    throw appErrorOf("AUTH_ROLE_FORBIDDEN");
  }
}

export interface AccessGuardDeps {
  db: NodePgDatabase<typeof schema>;
  jwtSecret: string;
  /** 시험에서 시각을 고정할 때 씁니다. */
  now?: () => Date;
}

function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  const match = typeof header === "string" ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  return match?.[1] ?? null;
}

/**
 * Fastify 훅을 만드는 함수. 다른 이슈의 라우트도 이것으로 접근 조건을 붙입니다.
 * 라우트의 `onRequest`에 붙입니다. 본문을 읽고 검증하기 전에 돌아, 토큰 없는 요청은 본문과 상관없이 401입니다(#898).
 *
 * 순서: 토큰 형식·서명(401 `AUTH_TOKEN_INVALID`) → 만료(401 `AUTH_TOKEN_EXPIRED`) → DB에서 계정 확인
 * → 삭제·정지(403 `AUTH_ACCOUNT_NOT_ACTIVE`) → DB 역할이 토큰의 `role`과 다름(401 `AUTH_TOKEN_INVALID`)
 * → 승인 상태(403 `AUTH_ACCOUNT_NOT_ACTIVE`, `allowInactive`면 통과) → 허용 역할(403 `AUTH_ROLE_FORBIDDEN`).
 * 통과하면 `request.authUser`에 DB의 현재 값을 담습니다.
 */
export function createAccessGuard(deps: AccessGuardDeps) {
  return (access: RouteAccess = {}) =>
    async (request: FastifyRequest): Promise<void> => {
      const token = bearerToken(request);
      if (token === null) {
        throw appErrorOf("AUTH_TOKEN_INVALID");
      }
      // 대상자 폰 토큰(F-AUTH-11)은 도움 요청·본인 확인·푸시 토큰 경로만 부릅니다. 그 밖의 경로(사건 목록, 보고서 등)는 403입니다.
      // 끊긴 폰은 먼저 401 `DEVICE_TOKEN_REVOKED`로 거절합니다. 경로가 `RECIPIENT`를 명시했을 때만 통과하고, 역할을 비운 경로도 통과시키지 않습니다.
      const phone = await authenticateRecipientDevice(deps, token);
      if (phone) {
        if (access.roles?.includes("RECIPIENT") !== true) {
          throw appErrorOf("AUTH_ROLE_FORBIDDEN");
        }
        request.recipientPhone = phone;
        return;
      }
      const verified = verifyAccessToken(token, { secret: deps.jwtSecret, now: deps.now });
      if (!verified.ok) {
        throw appErrorOf(verified.reason === "EXPIRED" ? "AUTH_TOKEN_EXPIRED" : "AUTH_TOKEN_INVALID");
      }
      const account = await findAccount(deps.db, verified.claims.userId);
      if (!account) {
        throw appErrorOf("AUTH_TOKEN_INVALID");
      }
      if (account.deletedAt !== null || account.status === "SUSPENDED") {
        throw appErrorOf("AUTH_ACCOUNT_NOT_ACTIVE");
      }
      if (account.role !== verified.claims.role) {
        throw appErrorOf("AUTH_TOKEN_INVALID");
      }
      checkAccess(account, access);
      request.authUser = { userId: account.id, role: account.role, status: account.status, mustChangePassword: account.mustChangePassword };
    };
}

/** 가드를 거친 요청의 사용자. 가드 없이 부르면 서버 실수이므로 던집니다. */
export function requireAuthUser(request: FastifyRequest): AuthUser {
  if (!request.authUser) {
    throw new Error("접근 가드를 거치지 않은 요청입니다");
  }
  return request.authUser;
}
