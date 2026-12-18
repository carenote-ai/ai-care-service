import { StatisticsQuery } from "@ai-care/contracts";
import { ok } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { aggregateStatistics } from "./statistics.aggregate.js";
import { listApprovedIncidentReports, listScopedIncidents } from "./statistics.repository.js";

// 사건·응답 통계 API (명세 04 F-MON-04, 06장 2-6, 이슈 #190). 사회복지사만 부르고(그 밖의 역할은 403 `AUTH_ROLE_FORBIDDEN`),
// 호출한 사회복지사에게 배정된 대상자의 사건만 셉니다. 배정 확인은 저장소 쿼리의 조인이 하고 응답은 숫자뿐입니다.

export interface StatisticsRoutesDeps {
  db: NodePgDatabase<typeof schema>;
  jwtSecret: string;
}

const STATISTICS_ROLES = ["SOCIAL_WORKER"] as const;

export function statisticsRoutes(deps: StatisticsRoutesDeps) {
  const guard = createAccessGuard(deps);

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.get(
      "/statistics",
      {
        schema: {
          tags: ["statistics"],
          summary:
            "사건·응답 통계(사회복지사). 기간(from 이상·to 미만, 감지 시각) 안의 배정 대상자 사건만, 테스트 사건 제외. 이어 간 사건은 건수를 따로 세고 응답 시간에서 뺌",
          querystring: StatisticsQuery,
        },
        preHandler: guard({ roles: STATISTICS_ROLES }),
      },
      async (request) => {
        const user = requireAuthUser(request);
        const { from, to } = request.query;
        const rows = await listScopedIncidents(deps.db, user.userId, new Date(from), new Date(to));
        const approved = await listApprovedIncidentReports(
          deps.db,
          rows.map((row) => row.id),
        );
        return ok(request.traceId, aggregateStatistics({ from, to }, rows, approved));
      },
    );
  };
}
