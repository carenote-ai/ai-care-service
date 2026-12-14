import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// 섀도 낙상 모델 점수는 기록용입니다(명세 03 F-DET-02, 부록 B 319번, #604).
// 경보, 의심 점수, 119, 서버 재계산(SR-18), 체인에서 읽지 않도록, 서버 코드에서 이 값을 쓰는 곳이 저장 경로뿐인지 확인합니다.
// 새로 읽는 곳이 생기면 이 시험이 실패합니다. 명세가 쓰는 곳을 정한 뒤에만 아래 목록을 늘립니다.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const SOURCES = ["backend/api/src", "backend/worker/src", "backend/dlq-handler/src", "packages/shared/src"];
const ALLOWED = [
  // 저장: 감지 이벤트의 값을 incident_devices 행에 넣습니다.
  "backend/api/src/devices/device-events.service.ts",
  "backend/api/src/devices/device-events.repository.ts",
  // 칸 정의
  "packages/shared/src/db/schema/incidents.ts",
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

  it("서버 재계산(fall-verification.ts)은 이 값을 읽지 않는다", () => {
    const source = readFileSync(join(ROOT, "backend/api/src/devices/fall-verification.ts"), "utf8");
    expect(source).not.toMatch(/shadow/i);
  });
});
