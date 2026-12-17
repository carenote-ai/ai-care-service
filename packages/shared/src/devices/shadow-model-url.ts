import { S3Client } from "@aws-sdk/client-s3";

// 섀도 낙상 모델을 받을 presigned GET URL (명세 03 F-DET-02 "모델 파일", 06장 3-9 "섀도 모델 받기", 부록 B 323번, 이슈 #651).
// - 모델은 비공개 S3 객체 `models/fall-shadow/<sha256>.onnx`에 있습니다(인프라 #634). 버킷 이름은 `SHADOW_MODEL_BUCKET`, 리전은 `AWS_REGION`에서 읽습니다.
// - 서명은 SDK 기본 자격 증명(운영은 API 파드 역할)으로 합니다. AWS 키를 코드·환경변수에 넣지 않습니다(가이드 4).
// - 서명 도구(`@aws-sdk/s3-request-presigner`)를 새로 들이지 않고, S3 클라이언트가 이미 가진 SigV4 서명기의 `presign`을 씁니다.
// - 서버는 객체가 있는지 보지 않습니다(06장 3-9). 버킷 이름과 URL은 로그·오류 문구에 남기지 않습니다.

/** presigned URL 유효 시간(초). 명세 03 F-DET-02·06장 3-9가 "유효 5분"으로 정한 값입니다. */
export const SHADOW_MODEL_URL_TTL_SEC = 300;

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** 비공개 버킷 안의 모델 객체 경로. 해시는 16진수 소문자 64자만 받습니다. */
export function shadowModelObjectKey(sha256: string): string {
  if (!SHA256_HEX.test(sha256)) {
    throw new Error("섀도 모델 해시는 16진수 소문자 64자여야 합니다");
  }
  return `models/fall-shadow/${sha256}.onnx`;
}

export interface ShadowModelUrlSigner {
  /** 그 해시의 모델 객체를 받을 presigned GET URL(유효 `SHADOW_MODEL_URL_TTL_SEC`초). */
  presign(sha256: string): Promise<string>;
}

export interface ShadowModelUrlSignerOptions {
  /** 시험용 고정 자격 증명. 운영은 비우고 SDK 기본 자격 증명을 씁니다. */
  credentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
  /** 서명 시각. 시험용입니다. */
  now?: () => Date;
}

interface SigV4Presigner {
  presign(
    request: { method: string; protocol: string; hostname: string; path: string; query: Record<string, string>; headers: Record<string, string> },
    options: { expiresIn: number; signingDate?: Date },
  ): Promise<{ protocol: string; hostname: string; path: string; query?: Record<string, string | string[] | null> }>;
}

/** 빈 문자열(`KEY=`)은 값이 없는 것으로 봅니다(`createS3DocumentStorage`와 같음). */
function valueOf(source: NodeJS.ProcessEnv, key: string): string | null {
  const value = source[key]?.trim();
  return value ? value : null;
}

function toUrl(signed: Awaited<ReturnType<SigV4Presigner["presign"]>>): string {
  const query = Object.entries(signed.query ?? {})
    .flatMap(([key, value]) => (value === null ? [] : (Array.isArray(value) ? value : [value]).map((one) => [key, one] as const)))
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
  return `${signed.protocol}//${signed.hostname}${signed.path}${query ? `?${query}` : ""}`;
}

/**
 * `SHADOW_MODEL_BUCKET`과 `AWS_REGION`이 있으면 서명 도구를, 하나라도 없으면 `null`을 돌려줍니다(로컬·시연).
 * `null`이면 API는 모델 해시가 없을 때처럼 404로 답하고 서버는 멈추지 않습니다(PR 본문 "확인이 필요한 점").
 * S3 클라이언트는 한 번만 만들어 재사용합니다(가이드 4).
 */
export function createS3ShadowModelUrlSigner(source: NodeJS.ProcessEnv = process.env, options: ShadowModelUrlSignerOptions = {}): ShadowModelUrlSigner | null {
  const bucket = valueOf(source, "SHADOW_MODEL_BUCKET");
  const region = valueOf(source, "AWS_REGION");
  if (!bucket || !region) return null;
  const client = new S3Client({ region, ...(options.credentials ? { credentials: options.credentials } : {}) });
  // 점이 든 버킷 이름은 가상 호스트 방식에서 TLS 인증서와 맞지 않아 경로 방식으로 씁니다.
  const pathStyle = bucket.includes(".");
  const hostname = pathStyle ? `s3.${region}.amazonaws.com` : `${bucket}.s3.${region}.amazonaws.com`;
  return {
    async presign(sha256) {
      const key = shadowModelObjectKey(sha256);
      const signer = (await client.config.signer()) as unknown as Partial<SigV4Presigner>;
      if (typeof signer.presign !== "function") {
        throw new Error("S3 서명기가 presign을 지원하지 않습니다");
      }
      const signed = await signer.presign(
        {
          method: "GET",
          protocol: "https:",
          hostname,
          path: pathStyle ? `/${bucket}/${key}` : `/${key}`,
          query: {},
          // S3 presigned URL은 본문 해시 대신 UNSIGNED-PAYLOAD로 서명합니다(`@aws-sdk/s3-request-presigner`와 같음).
          headers: { host: hostname, "x-amz-content-sha256": "UNSIGNED-PAYLOAD" },
        },
        { expiresIn: SHADOW_MODEL_URL_TTL_SEC, ...(options.now ? { signingDate: options.now() } : {}) },
      );
      return toUrl(signed);
    },
  };
}
