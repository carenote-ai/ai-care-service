// #212 할 일 3: KRDS 판을 올렸을 때 `packages/ui`가 쓰는 KRDS 변수·클래스가 사라지거나 이름이 바뀌었는지 봅니다.
// 설치된 `krds-uiux`의 CSS(토큰, 부품)에 없는 `--krds-*` 변수나 `krds-` 클래스를 쓰면 그 이름을 적어 실패합니다.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { krdsCssDir } from "../scripts/tokens.mjs";
import { UI_ROOT } from "./css-cascade.js";

const KRDS_FILES = ["token/krds_tokens.css", "component/output.css"];

function walk(dir: string, exts: string[]): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walk(path, exts);
    return exts.some((e) => name.endsWith(e)) ? [path] : [];
  });
}

/** 주석을 지웁니다(주석에 적힌 옛 이름은 쓰는 것이 아닙니다). */
function stripComments(source: string, isCss: boolean): string {
  const noBlock = source.replace(/\/\*[\s\S]*?\*\//g, "");
  return isCss ? noBlock : noBlock.replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/**
 * 설치된 KRDS가 가진 `--krds-*` 변수 이름. 정의한 것과, KRDS 자신의 CSS가 `var()`로 쓰는 것을 모두 셉니다.
 * (KRDS 1.1.0은 정의 없이 쓰는 변수가 몇 개 있고, 폰 값을 옮겨 적은 생성물이 그 규칙을 그대로 가져옵니다.
 *  KRDS가 이름을 바꾸거나 없애면 KRDS 자신의 사용도 함께 바뀌므로 이 기준으로도 판이 달라진 것을 알 수 있습니다.)
 */
function krdsVarNames(dir = krdsCssDir()): Set<string> {
  const names = new Set<string>();
  for (const file of KRDS_FILES) {
    const css = readFileSync(join(dir, file), "utf8");
    for (const m of css.matchAll(/--krds-([A-Za-z0-9-]+)\s*:/g)) names.add(m[1]!);
    for (const m of css.matchAll(/var\(\s*--krds-([A-Za-z0-9-]+)/g)) names.add(m[1]!);
  }
  return names;
}

/** 이 패키지가 쓰는 이름: 파일별로 모읍니다(생성된 CSS 포함). */
export function usedKrdsNames(): { vars: Map<string, string[]>; classes: Map<string, string[]> } {
  const vars = new Map<string, string[]>();
  const classes = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, name: string, file: string) => map.set(name, [...(map.get(name) ?? []), file]);
  for (const file of walk(join(UI_ROOT, "src"), [".css", ".ts", ".tsx"])) {
    if (/\.test\.tsx?$/.test(file)) continue;
    const rel = file.slice(UI_ROOT.length + 1);
    const text = stripComments(readFileSync(file, "utf8"), file.endsWith(".css"));
    for (const m of text.matchAll(/var\(\s*--krds-([A-Za-z0-9-]+)/g)) add(vars, m[1]!, rel);
    // CSS는 클래스 선택자(`.krds-…`)만, 코드는 글자 안의 클래스 이름만 봅니다(`#krds-masthead` 같은 id와 패키지 이름 `krds-uiux`는 클래스가 아닙니다).
    const classPattern = file.endsWith(".css") ? /(?<![\w-])\.krds-([a-z][a-z0-9_-]*[a-z0-9])(?![\w-]*\$\{)/g : /(?<![\w#.-])krds-([a-z][a-z0-9_-]*[a-z0-9])(?![\w-]*\$\{)/g;
    for (const m of text.matchAll(classPattern)) add(classes, m[1]!, rel);
  }
  return { vars, classes };
}

/** KRDS가 정의한 클래스 이름(`.krds-…`). */
function krdsClassNames(dir = krdsCssDir()): Set<string> {
  const names = new Set<string>();
  for (const file of KRDS_FILES) {
    for (const m of readFileSync(join(dir, file), "utf8").matchAll(/\.krds-([A-Za-z0-9_-]+)/g)) names.add(m[1]!);
  }
  return names;
}

/** 이 패키지가 스스로 정의하는 `--krds-*` 변수(KRDS 값을 덮어쓰는 것은 KRDS에도 있어야 하므로 여기 넣지 않습니다). */
const OWN_DEFINED_VARS = new Set<string>();

describe("KRDS 판 검사", () => {
  it("packages/ui가 쓰는 --krds-* 변수는 모두 설치된 krds-uiux CSS에 있다", () => {
    const known = krdsVarNames();
    const { vars } = usedKrdsNames();
    expect(vars.size).toBeGreaterThan(50); // 검사가 비어 통과하지 않게
    const missing = [...vars].filter(([name]) => !known.has(name) && !OWN_DEFINED_VARS.has(name)).map(([name, files]) => `--krds-${name} (${[...new Set(files)].join(", ")})`);
    expect(missing, `krds-uiux에 없는 변수: ${missing.join(" | ")}`).toEqual([]);
  });

  it("packages/ui가 쓰는 krds- 클래스는 모두 설치된 krds-uiux CSS에 있다", () => {
    const known = krdsClassNames();
    const { classes } = usedKrdsNames();
    expect(classes.size).toBeGreaterThan(5);
    const missing = [...classes].filter(([name]) => !known.has(name)).map(([name, files]) => `.krds-${name} (${[...new Set(files)].join(", ")})`);
    expect(missing, `krds-uiux에 없는 클래스: ${missing.join(" | ")}`).toEqual([]);
  });

  it("없는 이름을 쓰면 그 이름을 적어 실패한다(검사 자체의 시험)", () => {
    const known = krdsVarNames();
    expect(known.has("없는-이름")).toBe(false);
    expect(known.has("color-light-primary-50")).toBe(true);
    expect(krdsClassNames().has("btn")).toBe(true);
    expect(krdsClassNames().has("없는-클래스")).toBe(false);
  });
});
