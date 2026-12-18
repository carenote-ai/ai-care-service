import { DeviceStateQuery, type DeviceStateResponse } from "@ai-care/contracts";
import { appErrorOf, ok, serverTimeMeta } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import type { RecheckService } from "../realtime/recheck.service.js";
import type { IncidentModeService } from "../realtime/incident-mode.service.js";
import { findDevice } from "./device-events.repository.js";
import type { DeviceTokenClaims, DeviceTokenVerifier } from "./device-token.js";

// `GET /api/v1/devices/{deviceId}/state` (명세 06장 2-3, 03 F-DET-07 4번). 기기 토큰으로 부릅니다.
// 사건 모드를 유지할지는 서버가 `INCIDENT_MODE_STOP`을 보낼 때와 같은 판정 함수의 답입니다.
// 응답 형식은 contracts `DeviceStateResponse`, 쿼리는 `DeviceStateQuery`입니다.
// 사건 모드에서는 쿼리의 자세 요약(`posture`)을 받아 재확인의 두 번째 자료로 둡니다(03 F-ESC-11, #177). 좌표는 받지 않습니다.
// 재확인 중 요청 번호·순번이 맞지 않으면 409 `RECHECK_DATA_REJECTED`이고, 기기는 다음 호출에서 새 요청 번호를 받습니다.
// 송출 지시 `stream`(06장 2-3·5, #185): 사건 모드를 유지하는 사건에서 이 기기가 송출해야 하면 `STREAM_START`와 같은 내용, 아니면 null.
//   WebSocket이 끊겨 FCM `CHECK_STATE`만 받은 감지 앱이 여기서 송출을 시작하고, null이면 송출을 멈춥니다.

export interface DeviceStateDeps {
  db: NodePgDatabase<typeof schema>;
  verifyDeviceToken: DeviceTokenVerifier;
  modes: Pick<IncidentModeService, "deviceState"> & Partial<Pick<IncidentModeService, "streamInstruction">>;
  /** 사건 모드의 자세 요약 받기(F-ESC-11, #177) */
  rechecks: Pick<RecheckService, "handleSummary">;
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
          // 좌표 칸처럼 모르는 칸은 오류로 보지 않고 버립니다.
          querystring: DeviceStateQuery,
        },
        // 기기 토큰 서명은 쿼리 검증보다 먼저 봅니다(토큰 없으면 쿼리와 상관없이 401, #898).
        onRequest: async (request) => {
          claimsOf(deps, request);
        },
      },
      async (request) => {
        const claims = claimsOf(deps, request);
        const device = await findDevice(deps.db, claims.deviceId);
        if (!device || device.tokenId !== claims.tokenId) {
          throw appErrorOf("AUTH_TOKEN_INVALID");
        }
        if (device.status !== "ACTIVE" || device.revokedAt !== null) {
          throw appErrorOf("DEVICE_TOKEN_REVOKED");
        }
        const query = request.query as DeviceStateQuery;
        const state = await deps.modes.deviceState(device.recipientId);
        if (state.isIncidentMode && state.incidentId && query.posture !== undefined) {
          const outcome = await deps.rechecks.handleSummary(
            { id: device.id, recipientId: device.recipientId, tokenId: device.tokenId },
            { incidentId: state.incidentId, posture: query.posture, recheckRequestId: query.recheckRequestId, seq: query.seq, traceId: request.traceId },
          );
          if (outcome.kind === "REJECTED") {
            throw appErrorOf("RECHECK_DATA_REJECTED");
          }
        }
        const data: DeviceStateResponse = {
          incidentMode: state.isIncidentMode,
          incidentId: state.incidentId,
          recoveryPending: state.recoveryPending,
          recheckRequestId: state.recheckRequestId,
          stream: state.isIncidentMode && state.incidentId && deps.modes.streamInstruction ? await deps.modes.streamInstruction(state.incidentId, device.id, request.traceId) : null,
        };
        return ok(request.traceId, data, serverTimeMeta());
      },
    );
  };
}

/** 기기 토큰의 서명과 경로의 기기 ID를 확인합니다. 틀리면 401 `AUTH_TOKEN_INVALID`. */
function claimsOf(deps: DeviceStateDeps, request: FastifyRequest): DeviceTokenClaims {
  const { deviceId } = request.params as { deviceId: string };
  const authorization = request.headers.authorization;
  const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : "";
  const claims = token ? deps.verifyDeviceToken(token) : null;
  if (!claims || claims.deviceId !== deviceId) {
    throw appErrorOf("AUTH_TOKEN_INVALID");
  }
  return claims;
}
