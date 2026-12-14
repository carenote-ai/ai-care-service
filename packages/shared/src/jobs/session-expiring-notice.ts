import { randomUUID } from "node:crypto";
import { and, eq, gte, inArray } from "drizzle-orm";
import { listExpiringRefreshTokens } from "../auth/refresh-token-expiry.js";
import type { DetectionConfig } from "../config/schema.js";
import { notifications } from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import type { Outbox, OutboxDatabase } from "../queue/outbox.js";
import { JOB_NAMES, runDailyJob, type JobRunOutcome } from "./job-runs.js";

// 갱신 토큰 만료 전 로그인 만료 알림 (이슈 #153 할 일 6, G-41·G-19, 부록 B 240번).
// 하루 한 번(`job_runs`의 `SESSION_EXPIRING_NOTICE`), 갱신 토큰이 `auth.refresh_expiring_notice_day`일 안에 만료되는 사용자에게
// 일반 채널 `SESSION_EXPIRING`을 보냅니다. 받는 사람은 본인이고 가리키는 대상은 없습니다(누르면 역할별 홈).
// 같은 사용자·같은 만료에는 한 번만 보냅니다: 그 만료 시각의 알림 기간(만료 − notice_day일) 안에 이미 만든 `SESSION_EXPIRING`이 있으면 건너뜁니다.
// 다시 로그인해 만료가 늦춰지면 새 알림 기간이 시작되므로 다음 만료 전에 다시 받습니다.

export interface SessionExpiringNoticeResult extends Record<string, unknown> {
  /** 만료 예정 사용자 수 */
  expiring: number;
  /** 이번에 알림을 만든 수 */
  notified: number;
  /** 같은 만료로 이미 받아 건너뛴 수 */
  alreadyNotified: number;
}

export interface SessionExpiringNoticeDeps {
  db: OutboxDatabase;
  outbox: Outbox;
  config: Pick<DetectionConfig, "auth">;
  logger: Logger;
  /** 실행 기록에 쓰는 오늘 날짜(한국 시간 `YYYY-MM-DD`) */
  runDate: string;
}

export async function runSessionExpiringNoticeJob(deps: SessionExpiringNoticeDeps): Promise<JobRunOutcome<SessionExpiringNoticeResult>> {
  const traceId = randomUUID();
  const noticeDay = deps.config.auth.refresh_expiring_notice_day;
  return runDailyJob({
    db: deps.db,
    logger: deps.logger,
    jobName: JOB_NAMES.SESSION_EXPIRING_NOTICE,
    runDate: deps.runDate,
    traceId,
    run: async () => {
      const expiring = await listExpiringRefreshTokens(deps.db, noticeDay);
      if (expiring.length === 0) {
        return { expiring: 0, notified: 0, alreadyNotified: 0 };
      }
      const earliestWindow = new Date(Math.min(...expiring.map((item) => item.expiresAt.getTime())) - noticeDay * 24 * 60 * 60 * 1000);
      const sent = await deps.db
        .select({ userId: notifications.userId, createdAt: notifications.createdAt })
        .from(notifications)
        .where(
          and(
            eq(notifications.type, "SESSION_EXPIRING"),
            inArray(
              notifications.userId,
              expiring.map((item) => item.userId),
            ),
            gte(notifications.createdAt, earliestWindow),
          ),
        );

      let notified = 0;
      for (const item of expiring) {
        const windowStart = item.expiresAt.getTime() - noticeDay * 24 * 60 * 60 * 1000;
        if (sent.some((row) => row.userId === item.userId && row.createdAt.getTime() >= windowStart)) {
          continue;
        }
        await deps.outbox.transaction(async (ctx) => {
          await requestGeneralNotification(ctx, { userId: item.userId, type: "SESSION_EXPIRING", reference: null, traceId });
        });
        notified += 1;
      }
      return { expiring: expiring.length, notified, alreadyNotified: expiring.length - notified };
    },
  });
}
