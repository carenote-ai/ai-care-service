import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { z } from "zod";

// S3 `data` 버킷 접속 (명세 04 F-VLOG-03 4번, 인프라 3.10). 파일 경로에는 개인정보를 넣지 않습니다. 업로드·다운로드는 항상 API를 거칩니다.
// AWS 키는 코드·환경변수에 넣지 않고 SDK 기본 자격 증명을 씁니다. 로컬은 s3mock의 더미 값입니다.

export interface DocumentStorage {
  put(key: string, body: Uint8Array | string, contentType: string): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  /** 파일을 지웁니다. 없는 파일이어도 오류 없이 끝납니다(S3와 같음). 보존 기간 삭제(#153)가 씁니다. */
  delete(key: string): Promise<void>;
}

/** 저장 경로. 문서 ID만 들어가고 이름·번호는 넣지 않습니다. */
export const documentKeys = {
  original: (documentId: string) => `documents/${documentId}/original.pdf`,
  text: (documentId: string) => `documents/${documentId}/text.txt`,
} as const;

const envSchema = z.object({
  S3_BUCKET: z.string().min(1),
  /** 로컬 대체(s3mock) 주소. 운영은 비웁니다. */
  S3_ENDPOINT: z.string().min(1).optional(),
  S3_FORCE_PATH_STYLE: z.enum(["true", "false"]).optional(),
  AWS_REGION: z.string().min(1).optional(),
});

/** 빈 문자열(`KEY=`)은 값이 없는 것으로 봅니다. 루트 `.env.example`처럼 이름만 적어 둔 설정이 켜기를 막지 않게 합니다. */
function withoutBlank(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([, value]) => value === undefined || value.trim() !== ""));
}

export function createS3DocumentStorage(source: NodeJS.ProcessEnv = process.env): DocumentStorage {
  const parsed = envSchema.safeParse(withoutBlank(source));
  if (!parsed.success) {
    const keys = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
    throw new Error(`환경변수를 확인해 주세요: ${keys.join(", ")}`);
  }
  const env = parsed.data;
  // 클라이언트는 프로그램마다 하나만 만들어 재사용합니다(가이드 4).
  const client = new S3Client({
    ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
    ...(env.AWS_REGION ? { region: env.AWS_REGION } : {}),
    forcePathStyle: env.S3_FORCE_PATH_STYLE === "true",
  });
  return {
    async put(key, body, contentType) {
      await client.send(new PutObjectCommand({ Bucket: env.S3_BUCKET, Key: key, Body: body, ContentType: contentType }));
    },
    async get(key) {
      const response = await client.send(new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: key }));
      if (!response.Body) {
        throw new Error("S3 응답에 본문이 없습니다");
      }
      return response.Body.transformToByteArray();
    },
    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: key }));
    },
  };
}

/** 시험용 메모리 저장소. */
export function createMemoryDocumentStorage(): DocumentStorage & { keys(): string[] } {
  const objects = new Map<string, Uint8Array>();
  return {
    async put(key, body) {
      objects.set(key, typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body));
    },
    async get(key) {
      const found = objects.get(key);
      if (!found) {
        throw new Error("저장된 파일이 없습니다");
      }
      return found;
    },
    async delete(key) {
      objects.delete(key);
    },
    keys: () => [...objects.keys()],
  };
}
