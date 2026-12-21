import type { DashboardItem, DashboardSummary, RecipientListQuery, Role } from "@ai-care/contracts";
import { appErrorOf, decodeCursor, encodeCursor, type DetectionConfig } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import { loadActivationMissing } from "@ai-care/shared/recipients";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import * as repo from "./dashboard.repository.js";
import { dashboardStateOf, type DeviceCounts, type OpenIncidentFact } from "./dashboard.rules.js";
import type { ListScope } from "./recipients.repository.js";

// `GET /recipients?view=dashboard` (명세 06장 8-4, F-MON-01·F-MON-02, 이슈 #289).
// 역할은 라우터가, 배정 확인은 이 서비스가 합니다: 담당자는 `recipient_assignments`로 배정된 대상자만 읽고, 관리자는 전체입니다.
// 응답 필드는 허용 목록으로 하나씩 고릅니다(상세 주소·전화번호·비상연락망·건강정보는 읽지도 않습니다).

export interface DashboardDeps {
  db: NodePgDatabase<typeof schema>;
  config: DetectionConfig;
}

export interface DashboardActor {
  userId: string;
  role: Role;
}

const CursorPayload = z.object({ code: z.string() });
const NO_DEVICES: DeviceCounts = { total: 0, offline: 0, tooDark: 0 };

export function createDashboardService(deps: DashboardDeps) {
  const { db, config } = deps;

  return {
    /**
     * 대시보드 줄 목록. 기본은 운영 중(`ACTIVE`)인 대상자만이고 `status`로 고를 수 있습니다.
     * `level`·`badges`·`activeIncident`·`devices`·`lastMotionAt`·`hasVisitLogToday`는 모두 표에서 계산한 값입니다.
     * `summary`는 쪽과 관계없이 같은 범위의 대상자 전체를 센 상단 요약입니다(명세 06장 8-4 `meta.summary`, 이슈 #161).
     */
    async list(
      actor: DashboardActor,
      query: RecipientListQuery,
    ): Promise<{ items: DashboardItem[]; nextCursor: string | null; summary: DashboardSummary }> {
      if (actor.role !== "ADMIN" && actor.role !== "CARE_WORKER" && actor.role !== "SOCIAL_WORKER") {
        throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      }
      const scope: ListScope = { role: actor.role, userId: actor.userId };
      const afterCode = query.cursor ? decodeCursor(query.cursor, CursorPayload).code : undefined;
      const status = query.status ?? "ACTIVE";
      const [rows, summary] = await Promise.all([
        repo.listDashboardRecipients(db, { scope, status, afterCode, limit: query.limit }),
        repo.loadDashboardSummary(db, { scope, status, offlineThresholdSec: config.device.offline_threshold_sec }),
      ]);
      const page = rows.slice(0, query.limit);
      const ids = page.map((row) => row.id);

      const [deviceRows, incidentRows, visits] = await Promise.all([
        repo.loadDeviceSummaries(db, ids, config.device.offline_threshold_sec),
        repo.loadOpenIncidents(db, ids),
        repo.loadVisitLogsToday(db, ids),
      ]);
      const devicesBy = new Map(deviceRows.map((row) => [row.recipientId, row]));
      const incidentsBy = new Map<string, OpenIncidentFact[]>();
      for (const row of incidentRows) {
        incidentsBy.set(row.recipientId, [...(incidentsBy.get(row.recipientId) ?? []), row]);
      }

      // 준비 중 목록은 항목마다 못 채운 조건을 싣습니다(8-4, F-RCP-02 7번). 운영 중·종료 목록에는 칸이 없습니다.
      const missingBy = new Map<string, DashboardItem["activationMissing"]>();
      if (status === "PREPARING") {
        await Promise.all(page.map(async (row) => missingBy.set(row.id, await loadActivationMissing(db, row.id, config.device.offline_threshold_sec))));
      }
      const items = page.map((row): DashboardItem => {
        const device = devicesBy.get(row.id);
        const counts = device ? { total: device.total, offline: device.offline, tooDark: device.tooDark } : NO_DEVICES;
        const state = dashboardStateOf({ openIncidents: incidentsBy.get(row.id) ?? [], devices: counts, hasVisitFlag: visits.flagged.has(row.id) });
        return {
          id: row.id,
          name: row.name,
          level: state.level,
          badges: state.badges,
          lastMotionAt: device?.lastMotionAt ? device.lastMotionAt.toISOString() : null,
          hasVisitLogToday: visits.visited.has(row.id),
          devices: { total: counts.total, offline: counts.offline, tooDark: counts.tooDark },
          activeIncident: state.activeIncident,
          ...(status === "PREPARING" ? { activationMissing: missingBy.get(row.id) ?? [] } : {}),
        };
      });
      const last = page.at(-1);
      return { items, nextCursor: rows.length > query.limit && last ? encodeCursor({ code: last.recipientCode }) : null, summary };
    },
  };
}

export type DashboardService = ReturnType<typeof createDashboardService>;
