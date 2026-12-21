import { AdminOverviewResponse, type AdminOverviewQuery } from "@ai-care/contracts";
import type { DetectionConfig } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import { loadAlertReachability } from "@ai-care/shared/recipients";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { requireAdminAgencyId } from "../incidents/incidents.repository.js";
import {
  countDailyReports,
  countDevices,
  countInProgress,
  countPendingSignups,
  countTodayByStatus,
  countTodayFailedPush,
  countTodayResumed,
  listPrimaryAssignees,
  readToday,
} from "./overview.repository.js";

// 관리자 개요 `GET /admin/overview` (명세 02 F-ADM-01, 화면 `AD-010`, 이슈 #191). 읽기만 하고 조치·재배정은 없습니다.
// 응답은 숫자와 시각뿐이고 대상자·담당자의 이름·전화번호·주소와 사건·사용자 ID는 싣지 않습니다.
// 만든 값은 계약(`AdminOverviewResponse`)으로 한 번 더 검사해 내보냅니다.
//
// - 큐에 남은 작업 수: 큐 속성을 읽을 수 없으면(권한 없음·주소 없음·시간 초과) `null`입니다. 인프라가 읽기 권한을 확인하기 전에는 `null`일 수 있습니다.
// - 재기동 후 처리 결과(`lastRestartResult`): 서버가 켜질 때 다시 발행한 타이머 수 등을 남기는 기록이 아직 없어 항상 `null`입니다(F-OPS-04 5번의 기록 위치는 미정).
// - 일일 리포트 배치 진행률: 어제 날짜의 대상자(운영 중이고 그 날이 끝나기 전에 등록) 수와 일일 리포트가 만들어진 수입니다.
//   자료가 없어 만들지 않은 날(F-RPT-01 3번)도 "만들어지지 않은" 쪽으로 세므로 100%가 되지 않을 수 있습니다. `[제안]`

export interface AdminOverviewDeps {
  db: NodePgDatabase<typeof schema>;
  config: Pick<DetectionConfig, "auth" | "device">;
  /** 큐에 남은 작업 수의 합. 읽을 수 없으면 `null`을 돌려주거나 던집니다. 없으면 `null`로 둡니다. */
  readQueueBacklog?: () => Promise<number | null>;
}

const STATUS_KEYS = ["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING", "ESCALATED_119", "RESOLVED", "DISMISSED"] as const;

export function createAdminOverviewService(deps: AdminOverviewDeps) {
  const { db, config } = deps;

  async function backlog(): Promise<number | null> {
    if (!deps.readQueueBacklog) return null;
    try {
      return await deps.readQueueBacklog();
    } catch {
      return null;
    }
  }

  return {
    async view(actorUserId: string, query: AdminOverviewQuery): Promise<AdminOverviewResponse> {
      const agencyId = await requireAdminAgencyId(db, actorUserId);
      const scope = { agencyId, includeTest: query.includeTest };
      const today = await readToday(db);

      const [byStatusMap, resumedCount, progress, failedPushCount, devices, pendingSignupCount, assignees, daily, queueBacklogCount] = await Promise.all([
        countTodayByStatus(db, scope, today),
        countTodayResumed(db, scope, today),
        countInProgress(db, scope),
        countTodayFailedPush(db, scope, today),
        countDevices(db, agencyId, config.device.offline_threshold_sec),
        countPendingSignups(db, agencyId),
        listPrimaryAssignees(db, agencyId, config.auth.inactive_warn_day),
        countDailyReports(db, agencyId, today),
        backlog(),
      ]);

      const reachability = await loadAlertReachability(
        db,
        assignees.map((row) => row.userId),
      );
      const byStatus = Object.fromEntries(STATUS_KEYS.map((key) => [key, byStatusMap.get(key) ?? 0])) as AdminOverviewResponse["incidents"]["byStatus"];
      const total = STATUS_KEYS.reduce((sum, key) => sum + byStatus[key], 0);

      return AdminOverviewResponse.parse({
        today: { from: today.from.toISOString(), to: today.to.toISOString() },
        includeTest: query.includeTest,
        incidents: { total, byStatus, inProgress: progress.inProgress, resumedCount, overdueCount: progress.overdue },
        devices,
        pendingSignupCount,
        failedPushCount,
        queueBacklogCount,
        assignees: {
          unreachableCount: assignees.filter((row) => reachability.get(row.userId) !== true).length,
          inactiveCount: assignees.filter((row) => row.isInactive).length,
        },
        dailyReportBatch: { targetDate: today.yesterday, total: daily.total, created: daily.created, ratio: daily.total === 0 ? null : daily.created / daily.total },
        lastRestartResult: null,
      });
    },
  };
}
