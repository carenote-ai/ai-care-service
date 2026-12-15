import { randomBytes, randomUUID } from "node:crypto";
import { DeviceShadowModelResponse } from "@ai-care/contracts";
import { createLogger, loadAppliedConfig } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import type { ShadowModelUrlSigner } from "@ai-care/shared/devices";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { configVersionOf, pickDetectorValues } from "./device-config.js";
import { createDeviceTokenVerifier, signDeviceToken } from "./device-token.js";

// `GET /api/v1/devices/{deviceId}/shadow-model` (명세 03 F-DET-02 "모델 파일", 06장 3-9 "섀도 모델 받기", 이슈 #651).
// DB 없이 기기 행 조회만 가짜로 바꿔 경로 전체(인증 → 해시 → URL → 응답 봉투)를 확인합니다. 실제 PostgreSQL 시험은 device-config.db.test.ts에 있습니다.
// 버킷 이름·URL은 가짜 값이고, 서명 자체는 packages/shared `shadow-model-url.test.ts`가 확인합니다.

const SECRET = randomBytes(24).toString("hex");
const SHA = "0123456789abcdef".repeat(4);
const FAKE_URL = "https://example-shadow-bucket.s3.ap-northeast-2.amazonaws.com/models/fall-shadow/x.onnx?X-Amz-Signature=fake";

type DeviceRow = { tokenId: string | null; status: string; revokedAt: Date | null };

/** `select().from().where().limit()` 하나만 흉내 냅니다. 경로는 기기 ID로 한 행만 읽습니다. */
function fakeDb(rows: Map<string, DeviceRow>, lastDeviceId: { value: string }) {
  const chain = {
    select: () => chain,
    from: () => chain,
    where: () => chain,
    limit: async () => {
      const row = rows.get(lastDeviceId.value);
      return row ? [row] : [];
    },
  };
  return chain as unknown as NodePgDatabase<typeof schema>;
}

const operation = loadAppliedConfig({ profile: "operation" });
function versionsWith(modelSha256: string | null) {
  const config = { ...operation.config, shadow: { ...operation.config.shadow, model_sha256: modelSha256 } };
  const values = pickDetectorValues(config);
  return { profile: operation.profile, current: { configVersion: configVersionOf(values), values } };
}

describe("섀도 모델 받기 API (#651)", () => {
  const apps: FastifyInstance[] = [];
  const logLines: string[] = [];
  const logger = createLogger({ service: "test", write: (line: string) => void logLines.push(line) });
  afterAll(async () => {
    for (const app of apps) await app.close();
  });

  async function setup(options: { modelSha256: string | null; signer?: ShadowModelUrlSigner | null }) {
    const rows = new Map<string, DeviceRow>();
    const current = { value: "" };
    const presigned: string[] = [];
    const signer: ShadowModelUrlSigner | null =
      options.signer === undefined
        ? {
            async presign(sha256) {
              presigned.push(sha256);
              return FAKE_URL;
            },
          }
        : options.signer;
    const app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      deviceConfig: {
        db: fakeDb(rows, current),
        verifyDeviceToken: createDeviceTokenVerifier(SECRET),
        versions: versionsWith(options.modelSha256),
        minSupportedAppVersion: null,
        modelUrlSigner: signer,
      },
    });
    apps.push(app);
    const device = (status: "ACTIVE" | "REVOKED" = "ACTIVE") => {
      const deviceId = randomUUID();
      const tokenId = randomUUID();
      rows.set(deviceId, { tokenId, status, revokedAt: status === "REVOKED" ? new Date() : null });
      return { deviceId, tokenId, token: signDeviceToken({ deviceId, tokenId }, SECRET) };
    };
    const get = (deviceId: string, token: string | null) => {
      current.value = deviceId;
      return app.inject({ method: "GET", url: `/api/v1/devices/${deviceId}/shadow-model`, headers: token ? { authorization: `Bearer ${token}` } : {} });
    };
    return { device, get, presigned };
  }

  const codeOf = (res: { json(): unknown }) => (res.json() as { error: { code: string } }).error.code;

  it("200: 지금 설정의 해시로 만든 URL과 sha256을 싣고, 서버 시각과 no-store가 있다", async () => {
    const { device, get, presigned } = await setup({ modelSha256: SHA });
    const d = device();
    const res = await get(d.deviceId, d.token);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json() as { data: unknown; meta: { serverTime?: string } };
    const data = DeviceShadowModelResponse.parse(body.data);
    expect(data).toEqual({ url: FAKE_URL, sha256: SHA });
    expect(presigned).toEqual([SHA]);
    expect(Number.isNaN(Date.parse(body.meta.serverTime ?? ""))).toBe(false);
    expect(res.body).not.toContain(d.tokenId);
  });

  it("401 AUTH_TOKEN_INVALID: 토큰 없음, 서명 틀림, 다른 기기의 토큰, token_id 다름", async () => {
    const { device, get, presigned } = await setup({ modelSha256: SHA });
    const d = device();
    const other = device();
    const noToken = await get(d.deviceId, null);
    expect(noToken.statusCode).toBe(401);
    expect(codeOf(noToken)).toBe("AUTH_TOKEN_INVALID");
    const badSignature = await get(d.deviceId, signDeviceToken({ deviceId: d.deviceId, tokenId: d.tokenId }, "other-secret"));
    expect(badSignature.statusCode).toBe(401);
    expect(codeOf(badSignature)).toBe("AUTH_TOKEN_INVALID");
    const otherDevice = await get(d.deviceId, other.token);
    expect(otherDevice.statusCode).toBe(401);
    expect(codeOf(otherDevice)).toBe("AUTH_TOKEN_INVALID");
    const staleTokenId = await get(d.deviceId, signDeviceToken({ deviceId: d.deviceId, tokenId: randomUUID() }, SECRET));
    expect(staleTokenId.statusCode).toBe(401);
    expect(codeOf(staleTokenId)).toBe("AUTH_TOKEN_INVALID");
    const unknownDevice = randomUUID();
    const missing = await get(unknownDevice, signDeviceToken({ deviceId: unknownDevice, tokenId: randomUUID() }, SECRET));
    expect(missing.statusCode).toBe(401);
    expect(codeOf(missing)).toBe("AUTH_TOKEN_INVALID");
    expect(presigned).toEqual([]);
  });

  it("401 DEVICE_TOKEN_REVOKED: 폐기된 기기", async () => {
    const { device, get, presigned } = await setup({ modelSha256: SHA });
    const d = device("REVOKED");
    const res = await get(d.deviceId, d.token);
    expect(res.statusCode).toBe(401);
    expect(codeOf(res)).toBe("DEVICE_TOKEN_REVOKED");
    expect(presigned).toEqual([]);
  });

  it("404 RESOURCE_NOT_FOUND: 지금 설정의 해시가 null (지금 config/detection.yaml 값)", async () => {
    expect(operation.config.shadow.model_sha256).toBeNull();
    const { device, get, presigned } = await setup({ modelSha256: null });
    const d = device();
    const res = await get(d.deviceId, d.token);
    expect(res.statusCode).toBe(404);
    expect(codeOf(res)).toBe("RESOURCE_NOT_FOUND");
    expect(presigned).toEqual([]);
  });

  it("404 RESOURCE_NOT_FOUND: 버킷 설정이 없으면(로컬·시연) 해시가 있어도 404이고, 인증은 그대로 먼저 본다", async () => {
    const { device, get } = await setup({ modelSha256: SHA, signer: null });
    const d = device();
    const res = await get(d.deviceId, d.token);
    expect(res.statusCode).toBe(404);
    expect(codeOf(res)).toBe("RESOURCE_NOT_FOUND");
    expect((await get(d.deviceId, null)).statusCode).toBe(401);
  });

  it("presigned URL·토큰을 로그에 남기지 않는다", async () => {
    const { device, get } = await setup({ modelSha256: SHA });
    const d = device();
    expect((await get(d.deviceId, d.token)).statusCode).toBe(200);
    const text = logLines.join("\n");
    expect(text).toContain("shadow-model"); // 요청 로그는 남는다(경로만)
    expect(text).not.toContain("X-Amz-Signature");
    expect(text).not.toContain("example-shadow-bucket");
    expect(text).not.toContain(d.token);
  });
});
