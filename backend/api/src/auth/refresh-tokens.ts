import type { DetectionConfig } from "@ai-care/shared";
import type { DbExecutor } from "@ai-care/shared/queue";
import { listExpiringRefreshTokens, revokeAllRefreshTokens, type ExpiringRefreshToken } from "./auth.repository.js";

// 다른 이슈가 부르는 갱신 토큰 함수 (이슈 #82).

/**
 * 계정 ID를 받아 그 계정의 갱신 토큰을 모두 폐기합니다. 정지·역할 변경·승인 취소처럼 계정 상태나 역할을 바꾸는 이슈(#86, #163)가
 * 상태를 바꾸는 트랜잭션 안에서 부릅니다(S14). 폐기한 개수를 돌려줍니다.
 * 접근 토큰은 짧게 살지만, 요청마다 DB의 계정을 다시 확인하므로(`createAccessGuard`) 다음 요청부터 거부됩니다.
 */
export function revokeUserRefreshTokens(db: DbExecutor, userId: string): Promise<number> {
  return revokeAllRefreshTokens(db, userId);
}

/**
 * 갱신 토큰이 곧 만료되는 사용자 목록. 만료 `auth.refresh_expiring_notice_day`일 안에 드는 활성 계정입니다.
 * 하루 한 번 일반 푸시를 보내는 일은 #153이 이 함수와 #85의 일반 알림 요청 함수로 합니다.
 */
export function findRefreshTokensExpiringSoon(db: DbExecutor, config: DetectionConfig): Promise<ExpiringRefreshToken[]> {
  return listExpiringRefreshTokens(db, config.auth.refresh_expiring_notice_day);
}

export type { ExpiringRefreshToken };
