import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// 섀도 낙상 모델 점수는 기록용입니다(명세 03 F-DET-02, 부록 B 319·320번, #604·#612).
// 경보, 의심 점수, 119, 서버 재계산(SR-18), 체인에서 읽지 않도록, 서버 코드에서 이 값을 쓰는 곳이 저장 경로뿐인지 확인합니다.
// 새로 읽는 곳이 생기면 이 시험이 실패합니다. 명세가 쓰는 곳을 정한 뒤에만 아래 목록을 늘립니다.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const SOURCES = ["backend/api/src", "backend/worker/src", "backend/dlq-handler/src", "packages/shared/src"];
// 모델 파일 받기 API와 서명 도구(#651). 모델 해시·URL만 다루고 점수는 읽지 않습니다.
const MODEL_DOWNLOAD_FILES = ["backend/api/src/devices/device-config.routes.ts", "packages/shared/src/devices/shadow-model-url.ts"];

const ALLOWED = [
  // 저장: 감지 이벤트의 값을 incident_devices 행에 넣습니다.
  "backend/api/src/devices/device-events.service.ts",
  "backend/api/src/devices/device-events.repository.ts",
  // 저장: 기록 전용 메시지(SHADOW_FALL_RECORD)의 값을 shadow_fall_records 행에 넣습니다(#612).
  "backend/api/src/devices/shadow-fall-record.service.ts",
  // 칸 정의 (incident_devices.shadow_model, shadow_fall_records의 model_version·score)
  "packages/shared/src/db/schema/incidents.ts",
  "packages/shared/src/db/schema/devices.ts",
  // 모델 파일 받기(#651, 06장 3-9 "섀도 모델 받기"): 점수가 아니라 모델 해시와 presigned URL만 다룹니다(아래 시험이 점수를 읽지 않는지 확인).
  ...MODEL_DOWNLOAD_FILES,
];

// 기록 전용 메시지의 저장 표 `shadow_fall_records`(07장 4-3, #612)를 다루는 곳: 저장 경로, 보존 정리(07장 6), 칸 정의.
const RECORD_TABLE_ALLOWED = [
  "backend/api/src/devices/shadow-fall-record.service.ts",
  "packages/shared/src/jobs/retention-cleanup.ts",
  "packages/shared/src/db/schema/devices.ts",
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === "node_modules" || name === "dist" ? [] : sourceFiles(path);
    }
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

describe("섀도 모델 점수를 읽는 서버 코드 (#604)", () => {
  it("shadowModel·shadow_model을 다루는 파일은 저장 경로와 칸 정의뿐이다", () => {
    const found = SOURCES.flatMap((dir) => sourceFiles(join(ROOT, dir)))
      .filter((file) => /shadowModel|shadow_model/.test(readFileSync(file, "utf8")))
      .map((file) => relative(ROOT, file).replaceAll("\\", "/"))
      .sort();
    expect(found).toEqual([...ALLOWED].sort());
  });

  it("shadow_fall_records(shadowFallRecords)를 다루는 파일은 저장 경로·보존 정리·칸 정의뿐이다 (#612)", () => {
    const found = SOURCES.flatMap((dir) => sourceFiles(join(ROOT, dir)))
      .filter((file) => /shadowFallRecords|shadow_fall_records/.test(readFileSync(file, "utf8")))
      .map((file) => relative(ROOT, file).replaceAll("\\", "/"))
      .sort();
    expect(found).toEqual([...RECORD_TABLE_ALLOWED].sort());
  });

  it("모델 파일 받기(#651)는 섀도 점수를 읽지 않는다", () => {
    for (const file of MODEL_DOWNLOAD_FILES) {
      expect(readFileSync(join(ROOT, file), "utf8"), file).not.toMatch(/score/i);
    }
  });

  it("서버 재계산(fall-verification.ts)은 이 값을 읽지 않는다", () => {
    const source = readFileSync(join(ROOT, "backend/api/src/devices/fall-verification.ts"), "utf8");
    expect(source).not.toMatch(/shadow/i);
  });
});
