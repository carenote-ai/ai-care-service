// 완료 조건 3: 화면 코드에 직접 쓴 색·글자 크기·KRDS 클래스를 잡습니다.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ADVICE, checkSource } from "../scripts/check-raw-values.mjs";
import { UI_ROOT } from "./css-cascade.js";

const reasons = (src: string, ext = ".tsx") => checkSource(src, ext).map((f) => f.reason);

describe("직접 값 금지 검사", () => {
  it.each([
    ['<div className="bg-[#2e9e6b]" />', "hex 색"],
    ['const c = "#fff";', "hex 색"],
    ['<p className="text-[15px]" />', "Tailwind 임의값(px·rem·em·#)"],
    ['<p className="mt-[1.2rem]" />', "Tailwind 임의값(px·rem·em·#)"],
    ['<button className="krds-btn primary" />', "KRDS 클래스(krds-)"],
    ['const s = { c: "rgb(0, 0, 0)" };', "rgb()·hsl() 색"],
    ["<p style={{ fontSize: 15 }} />", "인라인 style의 색·글자 크기"],
    ['<p style={{ color: "red" }} />', "인라인 style의 색·글자 크기"],
  ])("실패: %s", (src, reason) => {
    expect(reasons(src)).toContain(reason);
  });

  it.each([
    '<div className="bg-primary text-body p-4 gap-3 rounded-card" />',
    "<Button variant=\"primary\">확인</Button>",
    "// 이슈 #211 참고",
    "/* #fff 같은 값은 쓰지 않음 */",
    'const url = "https://example.test/a#top";',
    "<div className=\"grid-cols-[1fr_2fr]\" />",
    "<span style={{ width: `${ratio * 100}%` }} />",
    "this.#cache.clear();",
  ])("통과: %s", (src) => {
    expect(reasons(src)).toEqual([]);
  });

  it("CSS 파일: 직접 쓴 색과 글자 크기를 잡고, 변수는 통과시킨다", () => {
    expect(reasons(".a { color: red; }", ".css")).toContain("CSS의 색·글자 크기 직접 값");
    expect(reasons(".a { font-size: 15px; }", ".css")).toContain("CSS의 색·글자 크기 직접 값");
    expect(reasons(".a { background: #fff; }", ".css")).toContain("hex 색");
    expect(reasons(".a { color: var(--cn-fg); font-size: var(--cn-fs-body); }", ".css")).toEqual([]);
  });

  it("명령으로 실행하면 찾은 곳과 안내를 출력하고 실패하며, 빼면 통과한다", () => {
    const dir = mkdtempSync(join(tmpdir(), "cn-raw-"));
    mkdirSync(join(dir, "pages"));
    const file = join(dir, "pages", "A.tsx");
    const script = join(UI_ROOT, "scripts", "check-raw-values.mjs");

    writeFileSync(file, 'export const A = () => <p className="text-[15px] krds-btn">x</p>;\n');
    const bad = spawnSync(process.execPath, [script, dir], { encoding: "utf8" });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("A.tsx:1");
    expect(bad.stderr).toContain(ADVICE);

    writeFileSync(file, 'export const A = () => <p className="text-body">x</p>;\n');
    const good = spawnSync(process.execPath, [script, dir], { encoding: "utf8" });
    expect(good.status).toBe(0);
  });
});
