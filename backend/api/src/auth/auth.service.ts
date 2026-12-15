import { randomBytes } from "node:crypto";
import type { LoginRequest, LoginResponse, Role, TokenRefreshResponse } from "@ai-care/contracts";
import {
  appErrorOf,
  createAuditLog,
  generateRefreshToken,
  hashPassword,
  hashRefreshToken,
  issueAccessToken,
  verifyPassword,
  type DetectionConfig,
  type Logger,
} from "@ai-care/shared";
import { createAuditStore, type schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as repo from "./auth.repository.js";

// 로그인·토큰 갱신·로그아웃 (명세 02 F-AUTH-04, 이슈 #82).
// 시간·횟수는 모두 설정(`auth.*`)에서 읽습니다. 비밀번호·토큰은 로그와 오류 `details`에 넣지 않습니다.

export interface AuthDeps {
  db: NodePgDatabase<typeof schema>;
  config: DetectionConfig;
  /** 접근 토큰 서명 키(`AUTH_JWT_SECRET`) */
  jwtSecret: string;
  /** 쿠키로 부르는 요청에서 허용하는 `Origin`(`WEB_ORIGINS`) */
  webOrigins: readonly string[];
  /** 쿠키에 `Secure`를 붙일지(로컬 http만 허용하면 false) */
  secureCookie: boolean;
  logger: Logger;
}

export interface LoginResult {
  data: LoginResponse;
  /** `COOKIE` 방식일 때 쿠키로 내보낼 갱신 토큰과 만료 시각 */
  cookie: { token: string; expiresAt: Date } | null;
}

export interface RefreshResult {
  data: TokenRefreshResponse;
  refreshTokenExpiresAt: Date;
}

export interface LogoutInput {
  userId: string;
  /** 이 세션의 갱신 토큰(본문이나 쿠키). 없으면 이 사용자의 갱신 토큰을 모두 폐기합니다. */
  refreshToken: string | null;
  pushTokenId: string | null;
}

export function createAuthService(deps: AuthDeps) {
  const { db, config, jwtSecret, logger } = deps;
  const authConfig = config.auth;

  // 없는 ID로 로그인해도 비밀번호가 틀린 경우와 걸리는 시간이 비슷하도록 쓰는 해시(값은 아무도 모름).
  let dummyHash: Promise<string> | null = null;
  const getDummyHash = () => (dummyHash ??= hashPassword(randomBytes(16).toString("hex")));

  const refreshTtlDay = (role: Role) => (role === "ADMIN" ? authConfig.admin_refresh_token_ttl_day : authConfig.refresh_token_ttl_day);

  function accessTokenFor(userId: string, role: Role) {
    return issueAccessToken({ userId, role }, { secret: jwtSecret, ttlMin: authConfig.access_token_ttl_min });
  }

  async function recordLockAudit(userId: string, failedCount: number, traceId: string): Promise<void> {
    try {
      await createAuditLog({ store: createAuditStore(db) }).record({
        action: "LOGIN_LOCKED",
        actor: { type: "SYSTEM" },
        targetId: userId,
        result: "FAILURE",
        detail: { failedCount },
        traceId,
      });
    } catch (err) {
      // 감사 로그를 못 남겨도 로그인 실패 응답은 그대로 보냅니다. 서버 로그에는 남깁니다(사용자 ID만).
      logger.error("로그인 잠금 감사 로그를 남기지 못함", { traceId, userId, err });
    }
  }

  return {
    /**
     * 로그인 (F-AUTH-04 1~2·6번). 검사 순서: 없는 ID·삭제 → 잠금(429) → 시도를 먼저 셈(이미 잠겼으면 429)
     * → 비밀번호(틀리면 센 것을 그대로 두고, 이 시도로 최대치에 이르렀으면 감사 로그) → 정지(403 `AUTH_ACCOUNT_NOT_ACTIVE`)
     * → 클라이언트 종류와 역할(403 `AUTH_ROLE_FORBIDDEN`).
     * 시도를 대조 전에 세므로 동시에 온 요청도 잠금 시간마다 `auth.login_fail_max_count`개까지만 대조됩니다.
     * 틀린 것이 ID인지 비밀번호인지는 알리지 않고, 정지·역할은 비밀번호가 맞은 뒤에만 알립니다.
     */
    async login(body: LoginRequest, traceId: string): Promise<LoginResult> {
      const user = await repo.findLoginUser(db, body.loginId);
      if (!user || user.deletedAt !== null) {
        await verifyPassword(body.password, await getDummyHash());
        throw appErrorOf("AUTH_INVALID_CREDENTIALS");
      }
      if (user.lockRemainingSec > 0) {
        throw appErrorOf("AUTH_LOGIN_LOCKED", { retryAfterSec: user.lockRemainingSec });
      }
      const attempt = await repo.reserveLoginAttempt(db, user.id, { maxCount: authConfig.login_fail_max_count, lockMin: authConfig.login_lock_min });
      if (attempt.locked) {
        throw appErrorOf("AUTH_LOGIN_LOCKED", { retryAfterSec: attempt.lockRemainingSec });
      }
      if (!(await verifyPassword(body.password, user.passwordHash))) {
        if (attempt.justLocked) {
          logger.warn("로그인 실패가 쌓여 계정을 잠금", { traceId, userId: user.id });
          await recordLockAudit(user.id, attempt.failedCount, traceId);
        }
        throw appErrorOf("AUTH_INVALID_CREDENTIALS");
      }
      if (user.status === "SUSPENDED") {
        await repo.clearLoginFailures(db, user.id);
        throw appErrorOf("AUTH_ACCOUNT_NOT_ACTIVE");
      }
      const clientAllowsRole = body.clientType === "ADMIN_WEB" ? user.role === "ADMIN" : user.role !== "ADMIN" && user.role !== "RECIPIENT";
      if (!clientAllowsRole) {
        await repo.clearLoginFailures(db, user.id);
        throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      }

      const refreshToken = generateRefreshToken();
      const refreshTokenExpiresAt = await db.transaction(async (tx) => {
        await repo.recordLoginSuccess(tx, user.id);
        return repo.insertRefreshToken(tx, { userId: user.id, tokenHash: hashRefreshToken(refreshToken), ttlDay: refreshTtlDay(user.role) });
      });
      const access = accessTokenFor(user.id, user.role);
      const inCookie = body.tokenDelivery === "COOKIE";
      return {
        data: {
          accessToken: access.token,
          accessTokenExpiresAt: access.expiresAt.toISOString(),
          refreshToken: inCookie ? null : refreshToken,
          refreshTokenExpiresAt: refreshTokenExpiresAt.toISOString(),
          accountStatus: user.status,
          mustChangePassword: user.mustChangePassword,
        },
        cookie: inCookie ? { token: refreshToken, expiresAt: refreshTokenExpiresAt } : null,
      };
    },

    /**
     * 접근 토큰 갱신 (F-AUTH-04 3번). 갱신 토큰 값은 그대로 두고 유효기간만 다시 잡습니다(G-108).
     * 폐기됐거나 만료됐거나 모르는 토큰은 모두 401 `AUTH_TOKEN_INVALID`(앱은 로그인 화면으로 보냄)입니다.
     * 삭제·정지된 계정은 403 `AUTH_ACCOUNT_NOT_ACTIVE`이고, 승인 대기·반려 계정은 갱신됩니다(`ACTIVE`가 아니어도 되는 경로).
     */
    async refresh(refreshToken: string): Promise<RefreshResult> {
      const row = await repo.findRefreshToken(db, hashRefreshToken(refreshToken));
      if (!row || row.revokedAt !== null || row.isExpired) {
        throw appErrorOf("AUTH_TOKEN_INVALID");
      }
      const account = await repo.findAccount(db, row.userId);
      if (!account) {
        throw appErrorOf("AUTH_TOKEN_INVALID");
      }
      if (account.deletedAt !== null || account.status === "SUSPENDED") {
        throw appErrorOf("AUTH_ACCOUNT_NOT_ACTIVE");
      }
      const expiresAt = await repo.extendRefreshToken(db, row.id, refreshTtlDay(account.role));
      if (!expiresAt) {
        throw appErrorOf("AUTH_TOKEN_INVALID");
      }
      await repo.touchLastSeen(db, account.id);
      const access = accessTokenFor(account.id, account.role);
      return {
        data: {
          accessToken: access.token,
          accessTokenExpiresAt: access.expiresAt.toISOString(),
          // 갱신 토큰 교체(부록 B 330번)는 #640 기능 PR이 넣습니다. 그 전에는 값이 그대로라 새 값이 없습니다.
          refreshToken: null,
          refreshTokenExpiresAt: expiresAt.toISOString(),
        },
        refreshTokenExpiresAt: expiresAt,
      };
    },

    /**
     * 로그아웃 (F-AUTH-04 4번). 갱신 토큰과 그 기기의 푸시 토큰(`pushTokenId`, 선택)을 폐기합니다.
     * 어느 갱신 토큰인지 알 수 없으면(`refreshToken` 없음) 이 사용자의 갱신 토큰을 모두 폐기합니다.
     */
    async logout(input: LogoutInput): Promise<void> {
      await db.transaction(async (tx) => {
        if (input.refreshToken !== null) {
          await repo.revokeRefreshTokenByHash(tx, input.userId, hashRefreshToken(input.refreshToken));
        } else {
          await repo.revokeAllRefreshTokens(tx, input.userId);
        }
        if (input.pushTokenId !== null) {
          await repo.deletePushToken(tx, input.userId, input.pushTokenId);
        }
      });
    },
  };
}

export type AuthService = ReturnType<typeof createAuthService>;
