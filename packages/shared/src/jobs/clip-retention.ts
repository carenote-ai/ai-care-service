import { sql, type SQL } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";

// 사건 직전 10초 좌표(`incident_clips`)의 보존 기한 (명세 03장 F-INC-02, 07장 6, 부록 B 330번, 이슈 #639).
// 보존 정리 작업(`retention-cleanup.ts`의 `incidentClips` 단계)과 API 좌표 조회(`GET /incidents/{id}/clips`의 `isExpired`)가
// 이 파일 하나의 규칙을 씁니다. 규칙을 바꾸면 두 곳이 함께 바뀝니다.
//
// - 사건 보고서가 승인되면 승인 뒤 `retention.clip_after_report_day`일
// - 보고서가 없거나 승인 전이면 사건이 끝난 뒤 같은 날 수
// - 어떤 경우든 사건이 끝난 뒤 `retention.clip_max_after_close_day`일을 넘기지 않습니다(예: 끝난 지 80일 뒤 승인되면 90일째)
// - 진행 중인 사건(끝난 시각이 없음)은 지우지 않습니다
// 30일·90일과 키 이름은 `[제안]`(12/15 사용자 결정, 보안 확인 전)입니다.
// "끝난 시각"은 종료 시각(`closed_at`), 없으면 마지막 조치 시각입니다. 사건 상태가 `RESOLVED`·`DISMISSED`일 때만 끝난 것으로 봅니다.

type ClipRetention = Pick<DetectionConfig["retention"], "clip_after_report_day" | "clip_max_after_close_day">;

// 하루를 24시간으로 셉니다. SQL 쪽 `make_interval(days => …)`은 DB 시간대의 달력 날을 더하므로, 서머타임이 있는 시간대면 한 시간 어긋날 수 있습니다(UTC·한국 시간은 같음).
const DAY_MS = 24 * 60 * 60 * 1000;

/** 사건이 끝난 것으로 보는 상태 */
export const CLIP_CLOSED_INCIDENT_STATUSES = ["RESOLVED", "DISMISSED"] as const;

export interface ClipRetentionInput {
  /** 사건이 끝난 시각(종료 시각, 없으면 마지막 조치 시각). 진행 중이거나 알 수 없으면 null */
  closedAt: Date | null;
  /** 사건 보고서 승인 시각. 보고서가 없거나 승인 전이면 null */
  reportApprovedAt: Date | null;
}

/** 좌표를 지우는 시각. 이 시각이 되면(같거나 지나면) 만료입니다. 아직 정해지지 않았으면 null */
export function clipExpiresAt(input: ClipRetentionInput, retention: ClipRetention): Date | null {
  const keepMs = retention.clip_after_report_day * DAY_MS;
  const capAt = input.closedAt ? input.closedAt.getTime() + retention.clip_max_after_close_day * DAY_MS : null;
  if (input.reportApprovedAt) {
    const afterApproval = input.reportApprovedAt.getTime() + keepMs;
    return new Date(capAt === null ? afterApproval : Math.min(afterApproval, capAt));
  }
  if (input.closedAt) {
    return new Date(input.closedAt.getTime() + keepMs);
  }
  return null;
}

/**
 * `clipExpiresAt`과 같은 규칙의 SQL 식. 보존 정리 작업이 씁니다.
 * `closedAt`은 끝나지 않은 사건이면 NULL인 식, `approvedAt`은 승인 전·보고서 없음이면 NULL인 식이어야 합니다.
 * Postgres의 `LEAST`는 NULL을 건너뛰므로, 끝난 시각을 모르면 승인 뒤 기한만 씁니다.
 */
export function clipExpiresAtSql(input: { closedAt: SQL; approvedAt: SQL }, retention: ClipRetention): SQL {
  const keep = sql`make_interval(days => ${retention.clip_after_report_day}::int)`;
  const cap = sql`make_interval(days => ${retention.clip_max_after_close_day}::int)`;
  return sql`(CASE
    WHEN ${input.approvedAt} IS NOT NULL THEN LEAST(${input.approvedAt} + ${keep}, ${input.closedAt} + ${cap})
    ELSE ${input.closedAt} + ${keep}
  END)`;
}
