import { appErrorOf, ok, serverTimeMeta } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import type { FastifyInstance } from "fastify";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import type { IncidentModeService } from "../realtime/incident-mode.service.js";
import { findDevice } from "./device-events.repository.js";
import type { DeviceTokenVerifier } from "./device-token.js";

// `GET /api/v1/devices/{deviceId}/state` (명세 06장 2-3, 03 F-DET-07 4번). 기기 토큰으로 부릅니다.
// 사건 모드를 유지할지는 서버가 `INCIDENT_MODE_STOP`을 보낼 때와 같은 판정 함수의 답입니다.
//
// 응답 형식은 아직 `packages/contracts`에 없어 이 파일에 둡니다(명세 06장은 `recoveryPending`·`recheckRequestId`만 정함).
// 감지 앱(#122·#175)이 쓰기 전에 contracts PR로 옮겨야 합니다(PR 본문 "공통 약속 변경이 필요한 곳").

export const DeviceStateResponse = z.object({
  /** 사건 모드를 유지해야 하면 true. 기기는 이 값이 false면 좌표 전송을 멈춥니다. */
  incidentMode: z.boolean(),
  /** 사건 모드를 유지하는 사건. 아니면 null */
  incidentId: z.uuid().nullable(),
  /** 그 대상자에게 `RECOVERY_PENDING` 사건이 있으면 true (G-48) */
  recoveryPending: z.boolean(),
  /** 진행 중인 재확인 요청 번호. 없으면 null. 기기가 자세 요약에 실어 보냅니다 (G-74) */
  recheckRequestId: z.string().nullable(),
});
export type DeviceStateResponse = z.infer<typeof DeviceStateResponse>;

export interface DeviceStateDeps {
  db: NodePgDatabase<typeof schema>;
  verifyDeviceToken: DeviceTokenVerifier;
  modes: Pick<IncidentModeService, "deviceState">;
}

export function deviceStateRoutes(deps: DeviceStateDeps) {
  return async function register(app: FastifyInstance): Promise<void> {
    app.get(
      "/devices/:deviceId/state",
      {
        schema: {
          tags: ["devices"],
          summary: "기기가 사건 모드를 유지할지와 재확인 요청 번호. 응답에 서버 시각(meta.serverTime)",
          params: z.object({ deviceId: z.string() }),
          // 사건 모드에서 기기가 싣는 자세 요약·요청 번호·순번(F-ESC-11 `P1`)은 이 이슈에서 쓰지 않습니다. 있어도 오류로 보지 않습니다.
          querystring: z.looseObject({}),
        },
      },
      async (request) => {
        const { deviceId } = request.params as { deviceId: string };
        const authorization = request.headers.authorization;
        const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : "";
        const claims = token ? deps.verifyDeviceToken(token) : null;
        if (!claims || claims.deviceId !== deviceId) {
          throw appErrorOf("AUTH_TOKEN_INVALID");
        }
        const device = await findDevice(deps.db, claims.deviceId);
        if (!device || device.tokenId !== claims.tokenId) {
          throw appErrorOf("AUTH_TOKEN_INVALID");
        }
        if (device.status !== "ACTIVE" || device.revokedAt !== null) {
          throw appErrorOf("DEVICE_TOKEN_REVOKED");
        }
        const state = await deps.modes.deviceState(device.recipientId);
        const data: DeviceStateResponse = {
          incidentMode: state.isIncidentMode,
          incidentId: state.incidentId,
          recoveryPending: state.recoveryPending,
          recheckRequestId: state.recheckRequestId,
        };
        return ok(request.traceId, data, serverTimeMeta());
      },
    );
  };
}
