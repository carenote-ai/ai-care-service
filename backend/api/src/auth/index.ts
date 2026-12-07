// 인증·권한 모듈 (이슈 #82). 다른 이슈의 라우트는 여기서 가드와 배정 확인 함수를 가져다 씁니다.
export { checkAccess, createAccessGuard, requireAuthUser, type AccessGuardDeps, type AuthUser, type RouteAccess } from "./access.js";
export { assertRecipientAccess, canAccessRecipient, type RecipientAccessOptions, type RecipientActor } from "./assignment.js";
export { authRoutes } from "./auth.routes.js";
export type { AuthDeps } from "./auth.service.js";
export { parseWebOrigins, shouldMarkCookieSecure } from "./cookie.js";
export { findRefreshTokensExpiringSoon, revokeUserRefreshTokens, type ExpiringRefreshToken } from "./refresh-tokens.js";
