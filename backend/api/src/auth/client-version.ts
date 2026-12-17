import { compareAppVersion, HEADERS, parseAppVersion, type ClientVersionUnsupportedDetails } from "@ai-care/contracts";
import { appErrorOf, verifyAccessToken, type DetectionConfig } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import { and, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { FastifyRequest } from "fastify";

// 앱 버전 확인 (명세 02 F-OPS-07 "버전 확인", 06장 1 "최소 버전"·"앱 버전 헤더", 이슈 #123).
// 요청 헤더 `X-App-Version`이 `auth.min_supported_version`보다 낮으면 403 `CLIENT_VERSION_UNSUPPORTED`입니다.
// - 헤더가 없거나 `주.부.수` 형식이 아니면 헤더가 없는 것으로 보고, 설정값이 `null`이면 그 검사는 하지 않습니다(G-16).
// - 사건이 진행 중인 담당자의 긴급 API 요청(`EMERGENCY_ROUTES`)은 최소 지원 버전 검사에서 뺍니다.
// - `auth.security_blocked_version`보다 낮으면 사건 중에도 예외 없이 막고 `details.reason`을 `SECURITY_BLOCKED`로 합니다.
// - 감지 앱(기기 토큰)의 요청에는 내지 않습니다. 접근 토큰으로 읽히지 않는 요청은 이 검사를 건너뜁니다(기기 목록 경고와 운영 알림은 #99가 합니다).
// 접근 토큰 확인(서명·만료·계정 상태)은 `createAccessGuard`가 합니다. 여기서는 사용자 ID만 읽어 "사건 진행 중인 담당자"를 찾습니다.

/** 긴급 API: `ST-010`·`ST-020`·`CM-010` 긴급 띠가 부르는 사건 조회·조치·도착·열람 보고. `[제안]` 목록이라 PR 본문에 남깁니다. */
export const EMERGENCY_ROUTES: ReadonlySet<string> = new Set([
  "GET /incidents/:incidentId",
  "GET /incidents/:incidentId/clips",
  "GET /incidents/:incidentId/timeline",
  "PUT /incidents/:incidentId/outcome",
  "POST /incidents/:incidentId/actions",
  "POST /incidents/:incidentId/contact-view-extensions",
  "POST /incidents/:incidentId/live-tokens",
  "POST /incidents/:incidentId/live-extensions",
  "POST /incidents/:incidentId/state-confirmations",
  "GET /notifications/:notificationId",
  "POST /notifications/:notificationId/events",
  "POST /offline-view-logs",
]);

export interface ClientVersionDeps {
  db: NodePgDatabase<typeof schema>;
  config: Pick<DetectionConfig, "auth">;
  jwtSecret: string;
  /** 라우트 주소 앞의 접두사(`/api/v1`) */
  prefix: string;
  now?: () => Date;
}

const { incidents, recipientAssignments, CLOSED_INCIDENT_STATUSES } = schema;

/** 이 담당자가 배정된 대상자에 끝나지 않은 사건이 있는가 */
async function hasOpenIncident(db: ClientVersionDeps["db"], userId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: incidents.id })
    .from(incidents)
    .innerJoin(recipientAssignments, and(eq(recipientAssignments.recipientId, incidents.recipientId), eq(recipientAssignments.userId, userId)))
    .where(sql`${incidents.status} not in (${sql.join(CLOSED_INCIDENT_STATUSES.map((s) => sql`${s}`), sql`, `)})`)
    .limit(1);
  return row !== undefined;
}

function headerValue(request: FastifyRequest): string | undefined {
  const value = request.headers[HEADERS.APP_VERSION.toLowerCase()];
  return typeof value === "string" ? value : undefined;
}

function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  const match = typeof header === "string" ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  return match?.[1] ?? null;
}

/** Fastify `onRequest` 훅. 검사 전에 본문 검증이 끝나길 기다리지 않도록 가장 앞에서 돕니다. */
export function createClientVersionCheck(deps: ClientVersionDeps) {
  return async function checkClientVersion(request: FastifyRequest): Promise<void> {
    const minVersion = deps.config.auth.min_supported_version;
    const blockedVersion = deps.config.auth.security_blocked_version;
    if (minVersion === null && blockedVersion === null) {
      return;
    }
    const raw = headerValue(request);
    const current = parseAppVersion(raw);
    if (raw === undefined || current === null) {
      return;
    }
    const min = parseAppVersion(minVersion);
    const blocked = parseAppVersion(blockedVersion);
    const isBlocked = blocked !== null && compareAppVersion(current, blocked) < 0;
    const isBelowMin = min !== null && compareAppVersion(current, min) < 0;
    if (!isBlocked && !isBelowMin) {
      return;
    }
    // 접근 토큰이 있는 요청(앱 셸)에만 냅니다. 기기 토큰·토큰 없는 요청은 건너뜁니다.
    const token = bearerToken(request);
    const verified = token === null ? null : verifyAccessToken(token, { secret: deps.jwtSecret, now: deps.now });
    if (verified === null || !verified.ok) {
      return;
    }
    if (!isBlocked) {
      const url = request.routeOptions.url ?? "";
      const route = `${request.method} ${url.startsWith(deps.prefix) ? url.slice(deps.prefix.length) : url}`;
      if (EMERGENCY_ROUTES.has(route) && (await hasOpenIncident(deps.db, verified.claims.userId))) {
        return;
      }
    }
    const details: ClientVersionUnsupportedDetails = {
      currentVersion: raw,
      requiredVersion: (isBlocked ? blockedVersion : minVersion) as string,
      reason: isBlocked ? "SECURITY_BLOCKED" : null,
    };
    throw appErrorOf("CLIENT_VERSION_UNSUPPORTED", details);
  };
}
