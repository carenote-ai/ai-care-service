import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createS3ShadowModelUrlSigner, SHADOW_MODEL_URL_TTL_SEC, shadowModelObjectKey } from "./shadow-model-url.js";

// 섀도 모델 presigned URL (명세 03 F-DET-02, 06장 3-9, 이슈 #651). 네트워크 없이 서명만 확인합니다.
// 버킷 이름과 자격 증명은 가짜 값입니다(AWS 문서의 예시 키).
const SHA = "0123456789abcdef".repeat(4);
const BUCKET = "example-shadow-bucket";
const REGION = "ap-northeast-2";
const CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const NOW = new Date("2026-12-15T01:02:03Z");

const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();
const rfc3986 = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** AWS SigV4 쿼리 서명을 SDK 없이 다시 계산합니다(문서의 절차 그대로). */
function expectedSignature(url: URL): string {
  const params = [...url.searchParams.entries()].filter(([key]) => key !== "X-Amz-Signature");
  const canonicalQuery = params
    .map(([key, value]) => [rfc3986(key), rfc3986(value)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  const canonicalRequest = ["GET", url.pathname, canonicalQuery, `host:${url.host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const amzDate = url.searchParams.get("X-Amz-Date") as string;
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${REGION}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonicalRequest).digest("hex")].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${CREDENTIALS.secretAccessKey}`, day), REGION), "s3"), "aws4_request");
  return createHmac("sha256", key).update(toSign).digest("hex");
}

describe("섀도 모델 객체 경로", () => {
  it("models/fall-shadow/<sha256>.onnx이고, 소문자 64자가 아니면 만들지 않는다", () => {
    expect(shadowModelObjectKey(SHA)).toBe(`models/fall-shadow/${SHA}.onnx`);
    for (const bad of [SHA.toUpperCase(), SHA.slice(0, 63), `${SHA}0`, "", "../x", `${SHA.slice(0, 63)}/`]) {
      expect(() => shadowModelObjectKey(bad), bad).toThrow();
    }
  });
});

describe("섀도 모델 presigned URL", () => {
  it("버킷이나 리전이 없으면(빈 값 포함) 서명 도구를 만들지 않는다(로컬·시연은 404)", () => {
    expect(createS3ShadowModelUrlSigner({})).toBeNull();
    expect(createS3ShadowModelUrlSigner({ SHADOW_MODEL_BUCKET: BUCKET })).toBeNull();
    expect(createS3ShadowModelUrlSigner({ AWS_REGION: REGION })).toBeNull();
    expect(createS3ShadowModelUrlSigner({ SHADOW_MODEL_BUCKET: "  ", AWS_REGION: REGION })).toBeNull();
  });

  it("그 해시의 객체를 가리키는 유효 5분 GET URL이고, 서명이 SigV4 계산과 같다", async () => {
    const signer = createS3ShadowModelUrlSigner({ SHADOW_MODEL_BUCKET: BUCKET, AWS_REGION: REGION }, { credentials: CREDENTIALS, now: () => NOW });
    const url = new URL(await signer!.presign(SHA));
    expect(url.protocol).toBe("https:");
    expect(url.host).toBe(`${BUCKET}.s3.${REGION}.amazonaws.com`);
    expect(url.pathname).toBe(`/models/fall-shadow/${SHA}.onnx`);
    expect(SHADOW_MODEL_URL_TTL_SEC).toBe(300);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(url.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(url.searchParams.get("X-Amz-Date")).toBe("20261215T010203Z");
    expect(url.searchParams.get("X-Amz-Credential")).toBe(`AKIDEXAMPLE/20261215/${REGION}/s3/aws4_request`);
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(url.searchParams.get("x-amz-content-sha256")).toBe("UNSIGNED-PAYLOAD");
    // 쿼리에는 서명 값만 있고, 그 밖의 키(버킷·계정 정보 등)는 없습니다.
    expect([...url.searchParams.keys()].sort()).toEqual(
      ["X-Amz-Algorithm", "X-Amz-Credential", "X-Amz-Date", "X-Amz-Expires", "X-Amz-Signature", "X-Amz-SignedHeaders", "x-amz-content-sha256"].sort(),
    );
    expect(url.searchParams.get("X-Amz-Signature")).toBe(expectedSignature(url));
  });

  it("임시 자격 증명(파드 역할)이면 세션 토큰이 서명에 들어간다", async () => {
    const signer = createS3ShadowModelUrlSigner(
      { SHADOW_MODEL_BUCKET: BUCKET, AWS_REGION: REGION },
      { credentials: { ...CREDENTIALS, sessionToken: "FAKE/session+token=" }, now: () => NOW },
    );
    const url = new URL(await signer!.presign(SHA));
    expect(url.searchParams.get("X-Amz-Security-Token")).toBe("FAKE/session+token=");
    expect(url.searchParams.get("X-Amz-Signature")).toBe(expectedSignature(url));
  });

  it("점이 든 버킷 이름은 경로 방식 주소로 만든다", async () => {
    const signer = createS3ShadowModelUrlSigner({ SHADOW_MODEL_BUCKET: "example.shadow.bucket", AWS_REGION: REGION }, { credentials: CREDENTIALS, now: () => NOW });
    const url = new URL(await signer!.presign(SHA));
    expect(url.host).toBe(`s3.${REGION}.amazonaws.com`);
    expect(url.pathname).toBe(`/example.shadow.bucket/models/fall-shadow/${SHA}.onnx`);
    expect(url.searchParams.get("X-Amz-Signature")).toBe(expectedSignature(url));
  });

  it("해시 형식이 틀리면 서명하지 않는다", async () => {
    const signer = createS3ShadowModelUrlSigner({ SHADOW_MODEL_BUCKET: BUCKET, AWS_REGION: REGION }, { credentials: CREDENTIALS, now: () => NOW });
    await expect(signer!.presign(SHA.toUpperCase())).rejects.toThrow();
  });
});
