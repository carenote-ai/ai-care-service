// @vitest-environment jsdom
// #212 완료 조건 1·5: 부품 목록 화면에 packages/ui의 모든 부품이 있고, 앱의 실행 빌드에는 들어가지 않습니다.
import { cleanup, render } from "@testing-library/react";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as ui from "../src/index.js";
import { ENTRIES } from "../catalog/entries.js";
import { UI_ROOT } from "./css-cascade.js";

afterEach(cleanup);

/** `src/index.ts`가 내보내는 부품(대문자로 시작하고 소문자가 섞인 이름: `Button`, `FilterBar` …). 상수(`TEXT_SCALES`)·함수(`qrMatrix`)는 제외 */
const componentNames = () => Object.keys(ui).filter((name) => /^[A-Z][a-z]/.test(name));

describe("부품 목록 화면", () => {
  it("packages/ui가 내보내는 모든 부품이 목록에 이름이 올라 있다", () => {
    const listed = new Set(ENTRIES.flatMap((e) => e.parts));
    const missing = componentNames().filter((name) => !listed.has(name));
    expect(componentNames().length).toBeGreaterThan(40);
    expect(missing, `부품 목록(catalog/entries.tsx)에 없는 부품: ${missing.join(", ")}`).toEqual([]);
    // 목록에 올린 이름이 실제 부품이어야 합니다(이름만 적어 두는 것을 막음).
    const unknown = [...listed].filter((name) => !componentNames().includes(name));
    expect(unknown, `내보내지 않는 이름: ${unknown.join(", ")}`).toEqual([]);
  });

  it("목록에 올린 부품을 이름별로 실제로 그린다", () => {
    for (const entry of ENTRIES) {
      const { container, unmount } = render(<>{entry.render()}</>);
      expect(container.childElementCount, `${entry.id}가 비어 있습니다`).toBeGreaterThan(0);
      unmount();
    }
  });

  it("목록 화면은 앱이 쓰는 CSS 진입 파일과 같은 파일을 불러온다", () => {
    const main = readFileSync(join(UI_ROOT, "catalog", "main.tsx"), "utf8");
    expect(main).toContain('"../src/styles/index.css"');
  });
});

describe("실행 빌드에 들어가지 않는다", () => {
  it("패키지 진입점·내보내기·빌드 대상에 목록 화면이 없다", () => {
    const pkg = JSON.parse(readFileSync(join(UI_ROOT, "package.json"), "utf8")) as { exports: Record<string, unknown>; main: string };
    expect(JSON.stringify(pkg.exports)).not.toContain("catalog");
    expect(pkg.main).not.toContain("catalog");
    const build = JSON.parse(readFileSync(join(UI_ROOT, "tsconfig.build.json"), "utf8")) as { include: string[] };
    expect(build.include).toEqual(["src"]);
    expect(readFileSync(join(UI_ROOT, "src", "index.ts"), "utf8")).not.toContain("catalog");
  });

  it("앱이 packages/ui의 목록 화면을 불러오지 않는다", () => {
    for (const app of ["care-app", "admin-web"]) {
      const root = join(UI_ROOT, "..", "..", "apps", app);
      if (!existsSync(root)) continue;
      for (const file of ["vite.config.ts", "package.json", "index.html"]) {
        const path = join(root, file);
        if (existsSync(path)) expect(readFileSync(path, "utf8"), `${app}/${file}`).not.toMatch(/ui\/catalog|catalog\/entries/);
      }
    }
  });
});
