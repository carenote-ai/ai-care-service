import { describe, expect, it } from "vitest";
import { createS3DocumentStorage } from "./storage.js";

// 빈 문자열(`KEY=`)은 값이 없는 것으로 봅니다. 루트 `.env.example`이 이 모양이라, 예전에는 워커·API가 시작하다 죽었습니다.
describe("createS3DocumentStorage 환경변수", () => {
  it("S3_ENDPOINT·S3_FORCE_PATH_STYLE·AWS_REGION이 빈 문자열이어도 만든다", () => {
    expect(() => createS3DocumentStorage({ S3_BUCKET: "data", S3_ENDPOINT: "", S3_FORCE_PATH_STYLE: "", AWS_REGION: "" })).not.toThrow();
  });
  it("버킷이 비어 있거나 값이 틀리면 던진다", () => {
    expect(() => createS3DocumentStorage({ S3_BUCKET: "" })).toThrow("S3_BUCKET");
    expect(() => createS3DocumentStorage({ S3_BUCKET: "data", S3_FORCE_PATH_STYLE: "maybe" })).toThrow("S3_FORCE_PATH_STYLE");
  });
});
