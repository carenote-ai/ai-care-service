// 섀도 판정 값은 앱 어디에도 닿지 않습니다 (명세 08 F-AI-03 지킬 것, 이슈 #203 하지 말 것).
// 표 shadow_predictions와 뷰 ml_shadow_incidents는 인프라 Job·Grafana만 읽고 씁니다. 체인·알림·API·워커·앱 코드가 읽지 않으니 판정 행 유무가 1차 알림 시각과 체인 진행에 영향을 줄 수 없습니다.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "../../..");
const ROOTS = ["backend", "apps", "packages"];
/** 표 정의 자체와 이 약속을 지키는 시험만 이름을 적을 수 있습니다. */
const ALLOWED = new Set(["packages/shared/src/db/schema/ml.ts", "packages/shared/src/db/schema/index.ts"]);
const NAMES = /shadow_predictions|shadowPredictions|ml_shadow_incidents|fall_prob|fallProb|predicted_fall|predictedFall/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (["node_modules", "dist", "build", ".turbo", "migrations"].includes(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|kt|json|yaml|yml)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

describe("섀도 판정 값 격리 (#203)", () => {
  it("API·워커·DLQ 처리기·앱·공통 코드는 섀도 판정 표와 칸 이름을 쓰지 않는다", () => {
    const hits = ROOTS.flatMap((r) => walk(join(ROOT, r)))
      .map((f) => relative(ROOT, f))
      .filter((f) => !ALLOWED.has(f))
      .filter((f) => NAMES.test(readFileSync(join(ROOT, f), "utf8")));
    expect(hits).toEqual([]);
  });
});
