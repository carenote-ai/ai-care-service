import { DeviceCalibrationRequest, DeviceCalibrationResponse, DeviceShadowModelResponse } from "@ai-care/contracts";
import { appErrorOf, ok, serverTimeMeta } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import type { ShadowModelUrlSigner } from "@ai-care/shared/devices";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { buildDeviceConfigResponse, type DetectionConfigVersions } from "./device-config.js";
import type { DeviceTokenClaims, DeviceTokenVerifier } from "./device-token.js";

// `GET /api/v1/devices/{deviceId}/config` (명세 02 F-DEV-06, 06장 2-3·3-9, 이슈 #95). 기기 토큰으로 부릅니다.
// 감지 앱이 시작할 때와 `device.config_poll_min`마다 부릅니다(받는 쪽은 #96).
// 최소 지원 버전보다 낮은 앱에도 같은 응답을 줍니다(F-DEV-06 4번, 6장 1 "감지 앱 요청에는 403을 내지 않음").
// `GET /api/v1/devices/{deviceId}/shadow-model`(명세 03 F-DET-02 "모델 파일", 06장 3-9 "섀도 모델 받기", 이슈 #651)도 같은 기기 토큰 검사를 씁니다.

export interface DeviceConfigDeps {
  db: NodePgDatabase<typeof schema>;
  verifyDeviceToken: DeviceTokenVerifier;
  /** 서버가 켜질 때 만든 버전 정보(`activateDetectionConfig`). 감지 설정 응답은 요청마다 `currentVersion()`으로 저장된 민감도 묶음을 반영합니다(#673). */
  versions: Pick<DetectionConfigVersions, "profile" | "current" | "currentVersion">;
  /** `device.min_supported_app_version`. 비어 있으면 null */
  minSupportedAppVersion: string | null;
  /**
   * 섀도 모델 presigned URL 서명 도구(`SHADOW_MODEL_BUCKET`·`AWS_REGION`이 있을 때). 없으면(로컬·시연) 모델 받기 API는
   * 모델 해시가 `null`일 때처럼 404로 답합니다(명세에 없는 동작, PR 본문 "확인이 필요한 점").
   */
  modelUrlSigner?: ShadowModelUrlSigner | null;
}

const { devices, recipients } = schema;

export function deviceConfigRoutes(deps: DeviceConfigDeps) {
  return async function register(app: FastifyInstance): Promise<void> {
    app.get(
      "/devices/:deviceId/config",
      {
        schema: {
          tags: ["devices"],
          summary: "감지 설정값(현재 프로필 + 관리자가 고른 낙상 감지 민감도 묶음), 대상자 취침 시간대, 기기 위치·바닥 기준선, 설정 버전, 최소 지원 앱 버전. 응답에 서버 시각(meta.serverTime)",
          params: z.object({ deviceId: z.string() }),
        },
      },
      async (request, reply) => {
        const claims = claimsOf(deps, request);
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
            recipientStatus: recipients.status,
          })
          .from(devices)
          .innerJoin(recipients, eq(recipients.id, devices.recipientId))
          .where(eq(devices.id, claims.deviceId))
          .limit(1);
        checkDeviceRow(row, claims);
        // 관리자가 고른 낙상 감지 민감도는 다른 파드에서 바뀔 수 있어 요청마다 읽습니다(06장 3-9, #673).
        const current = await deps.versions.currentVersion();
        const data = buildDeviceConfigResponse({ profile: deps.versions.profile, current }, deps.minSupportedAppVersion, row);
        void reply.header("cache-control", "no-store");
        return ok(request.traceId, data, serverTimeMeta());
      },
    );

    app.get(
      "/devices/:deviceId/shadow-model",
      {
        schema: {
          tags: ["devices"],
          summary: "섀도 낙상 모델을 받을 presigned GET URL(유효 5분)과 지금 설정의 SHA-256. 모델 해시가 없으면 404. 응답에 서버 시각(meta.serverTime)",
          params: z.object({ deviceId: z.string() }),
        },
      },
      async (request, reply) => {
        const claims = claimsOf(deps, request);
        const [row] = await deps.db
          .select({ tokenId: devices.tokenId, status: devices.status, revokedAt: devices.revokedAt })
          .from(devices)
          .where(eq(devices.id, claims.deviceId))
          .limit(1);
        checkDeviceRow(row, claims);
        // 지금 설정(서버가 켜질 때 정한 버전)의 해시입니다. 감지 설정 응답의 `detection.shadow.modelSha256`과 같은 값입니다.
        const sha256 = shadowModelSha256Of(deps.versions);
        if (!sha256 || !deps.modelUrlSigner) {
          throw appErrorOf("RESOURCE_NOT_FOUND");
        }
        // URL·버킷 이름은 로그에 남기지 않습니다. 객체가 있는지는 보지 않습니다(06장 3-9).
        const data = DeviceShadowModelResponse.parse({ url: await deps.modelUrlSigner.presign(sha256), sha256 });
        void reply.header("cache-control", "no-store");
        return ok(request.traceId, data, serverTimeMeta());
      },
    );

    app.put(
      "/devices/:deviceId/calibration",
      {
        schema: {
          tags: ["devices"],
          summary: "바닥 기준선 저장(감지 앱, 기기 토큰). 화면 높이 비율 0~1, 범위 밖이면 400. 저장한 값은 감지 설정 응답의 device.floorLineY로 내려감. 응답에 서버 시각(meta.serverTime)",
          params: z.object({ deviceId: z.string() }),
          body: DeviceCalibrationRequest,
        },
        // 기기 토큰 서명은 본문 검증보다 먼저 봅니다(토큰 없으면 본문과 상관없이 401, #898). 기기 행은 처리기에서 봅니다.
        onRequest: async (request) => {
          claimsOf(deps, request);
        },
      },
      async (request, reply) => {
        const claims = claimsOf(deps, request);
        const [row] = await deps.db
          .select({ tokenId: devices.tokenId, status: devices.status, revokedAt: devices.revokedAt })
          .from(devices)
          .where(eq(devices.id, claims.deviceId))
          .limit(1);
        checkDeviceRow(row, claims);
        const { floorLineY } = request.body as DeviceCalibrationRequest;
        // 기준선은 numeric 칸이라 문자열로 저장합니다. 조건은 기기 행 하나뿐이고 상태 전이가 아니라 마지막 값이 이깁니다.
        await deps.db.update(devices).set({ floorLineY: String(floorLineY) }).where(eq(devices.id, claims.deviceId));
        const data = DeviceCalibrationResponse.parse({ floorLineY });
        void reply.header("cache-control", "no-store");
        return ok(request.traceId, data, serverTimeMeta());
      },
    );
  };
}

/** 지금 설정의 `shadow.model_sha256`. 없거나 `null`이면 null. */
export function shadowModelSha256Of(versions: Pick<DetectionConfigVersions, "current">): string | null {
  const value = versions.current.values.shadow.model_sha256;
  return typeof value === "string" ? value : null;
}

/** 기기 토큰의 서명과 경로의 기기 ID를 확인합니다. 틀리면 401 `AUTH_TOKEN_INVALID`. */
function claimsOf(deps: DeviceConfigDeps, request: FastifyRequest): DeviceTokenClaims {
  const { deviceId } = request.params as { deviceId: string };
  const authorization = request.headers.authorization;
  const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : "";
  const claims = token ? deps.verifyDeviceToken(token) : null;
  if (!claims || claims.deviceId !== deviceId) {
    throw appErrorOf("AUTH_TOKEN_INVALID");
  }
  return claims;
}

/** 기기 행의 `token_id`(다르면 401 `AUTH_TOKEN_INVALID`)와 폐기 여부(401 `DEVICE_TOKEN_REVOKED`)를 확인합니다. */
function checkDeviceRow<T extends { tokenId: string | null; status: string; revokedAt: Date | null }>(row: T | undefined, claims: DeviceTokenClaims): asserts row is T {
  if (!row || row.tokenId !== claims.tokenId) {
    throw appErrorOf("AUTH_TOKEN_INVALID");
  }
  if (row.status !== "ACTIVE" || row.revokedAt !== null) {
    throw appErrorOf("DEVICE_TOKEN_REVOKED");
  }
}
