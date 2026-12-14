import { appErrorOf, ok, serverTimeMeta } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { buildDeviceConfigResponse, type DetectionConfigVersions } from "./device-config.js";
import type { DeviceTokenVerifier } from "./device-token.js";

// `GET /api/v1/devices/{deviceId}/config` (명세 02 F-DEV-06, 06장 2-3·3-9, 이슈 #95). 기기 토큰으로 부릅니다.
// 감지 앱이 시작할 때와 `device.config_poll_min`마다 부릅니다(받는 쪽은 #96).
// 최소 지원 버전보다 낮은 앱에도 같은 응답을 줍니다(F-DEV-06 4번, 6장 1 "감지 앱 요청에는 403을 내지 않음").

export interface DeviceConfigDeps {
  db: NodePgDatabase<typeof schema>;
  verifyDeviceToken: DeviceTokenVerifier;
  /** 서버가 켜질 때 정한 지금 버전(`activateDetectionConfig`) */
  versions: Pick<DetectionConfigVersions, "profile" | "current">;
  /** `device.min_supported_app_version`. 비어 있으면 null */
  minSupportedAppVersion: string | null;
}

const { devices, recipients } = schema;

export function deviceConfigRoutes(deps: DeviceConfigDeps) {
  return async function register(app: FastifyInstance): Promise<void> {
    app.get(
      "/devices/:deviceId/config",
      {
        schema: {
          tags: ["devices"],
          summary: "감지 설정값(현재 프로필), 대상자 취침 시간대, 기기 위치·바닥 기준선, 설정 버전, 최소 지원 앱 버전. 응답에 서버 시각(meta.serverTime)",
          params: z.object({ deviceId: z.string() }),
        },
      },
      async (request, reply) => {
        const { deviceId } = request.params as { deviceId: string };
        const authorization = request.headers.authorization;
        const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : "";
        const claims = token ? deps.verifyDeviceToken(token) : null;
        if (!claims || claims.deviceId !== deviceId) {
          throw appErrorOf("AUTH_TOKEN_INVALID");
        }
        // 대상자 이름·주소·번호는 읽지 않습니다.
        const [row] = await deps.db
          .select({
            tokenId: devices.tokenId,
            status: devices.status,
            revokedAt: devices.revokedAt,
            location: devices.location,
            label: devices.label,
            floorLineY: devices.floorLineY,
            isDemoModeAllowed: devices.isDemoModeAllowed,
            sleepStart: recipients.sleepStart,
            sleepEnd: recipients.sleepEnd,
            liveVideoConsentedAt: recipients.liveVideoConsentedAt,
          })
          .from(devices)
          .innerJoin(recipients, eq(recipients.id, devices.recipientId))
          .where(eq(devices.id, claims.deviceId))
          .limit(1);
        if (!row || row.tokenId !== claims.tokenId) {
          throw appErrorOf("AUTH_TOKEN_INVALID");
        }
        if (row.status !== "ACTIVE" || row.revokedAt !== null) {
          throw appErrorOf("DEVICE_TOKEN_REVOKED");
        }
        const data = buildDeviceConfigResponse(deps.versions, deps.minSupportedAppVersion, row);
        void reply.header("cache-control", "no-store");
        return ok(request.traceId, data, serverTimeMeta());
      },
    );
  };
}
