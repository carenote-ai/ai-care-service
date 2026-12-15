// @ts-check
// 토큰 원본(tokens/theme.json)에서 CSS 세 개를 만드는 순수 함수입니다.
// build-tokens.mjs(파일 쓰기)와 테스트(생성물이 원본과 같은지)가 함께 씁니다.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export const GENERATED_FILES = ["theme-override.css", "cn-vars.css", "tailwind-theme.css"];

const HEADER = [
  "/*",
  " * 자동 생성 파일입니다. 손으로 고치지 않습니다.",
  " * 원본: packages/ui/tokens/theme.json  ·  다시 만들기: 루트에서 `pnpm tokens:build`",
  " */",
].join("\n");

/** KRDS 패키지의 CSS 폴더 */
export function krdsCssDir() {
  const require = createRequire(import.meta.url);
  // krds-uiux에는 exports가 없어 package.json 위치로 찾습니다.
  return join(dirname(require.resolve("krds-uiux/package.json")), "resources", "css");
}

/** KRDS가 정의한 변수 이름 모음 (`--krds-` 뒤 부분) */
export function readKrdsVarNames(cssDir = krdsCssDir()) {
  const names = new Set();
  for (const file of ["token/krds_tokens.css", "component/output.css"]) {
    const css = readFileSync(join(cssDir, file), "utf8");
    for (const m of css.matchAll(/--krds-([A-Za-z0-9-]+)\s*:/g)) names.add(m[1]);
  }
  return names;
}

/**
 * @param {any} theme tokens/theme.json의 내용
 * @param {Set<string>} krdsNames readKrdsVarNames()의 결과
 * @returns {Record<string, string>} 파일 이름 → 내용
 */
export function generate(theme, krdsNames) {
  /** @type {string[]} */
  const missing = [];
  /** KRDS 토큰 이름 → var(--krds-…). 없는 이름이면 모아 두었다가 한 번에 실패합니다. */
  /** @param {string} name */
  const k = (name) => {
    if (!krdsNames.has(name)) missing.push(name);
    return `var(--krds-${name})`;
  };
  /** 색 역할 값 → 기본 화면 / 선명한 화면의 KRDS 토큰 */
  /** @param {string | { light: string, highContrast: string }} value @param {"light" | "highContrast"} mode */
  const colorRef = (value, mode) => {
    const v = typeof value === "string" ? value : mode === "light" ? value.light : value.highContrast;
    if (v.startsWith("@")) return k(`color-${mode === "light" ? "light" : "high-contrast"}-${v.slice(1)}`);
    return k(`${mode === "light" ? "light" : "high-contrast"}-color-${v}`);
  };
  /** @param {Record<string, any>} obj @returns {[string, any][]} */
  const entries = (obj) => Object.entries(obj).filter(([key]) => !key.startsWith("$"));
  const mq = `@media (max-width: ${theme.mobileMaxWidth.value})`;

  // ---------- theme-override.css : KRDS 값을 덮어씀 ----------
  const steps = entries(theme.primary);
  // 선명한 화면의 primary. 따로 적지 않으면 기본 화면과 같은 값을 씁니다.
  const hcSteps = theme.primaryHighContrast ? entries(theme.primaryHighContrast) : steps;
  for (const [step] of steps) {
    k(`color-light-primary-${step}`);
    k(`color-high-contrast-primary-${step}`);
  }
  // danger는 기본 화면만 덮어씁니다. 선명한 화면은 KRDS 값 그대로입니다.
  const dangerSteps = theme.danger ? entries(theme.danger) : [];
  for (const [step] of dangerSteps) k(`color-light-danger-${step}`);
  k("typo-font-type");
  k("letter-spacing-none");
  const fontFamily = theme.font.family
    .map((/** @type {string} */ f) => (/^[a-z-]+$/.test(f) ? f : `'${f}'`))
    .join(", ");
  const btn = theme.button.mobile;
  const badge = theme.badge;
  const override = [
    HEADER,
    "",
    "/* 글꼴 선언. KRDS CSS에는 없어 직접 둡니다 (문서 4-4, 11-17). 파일은 빌드 묶음에 들어갑니다. */",
    "@font-face {",
    `  font-family: '${theme.font.family[0]}';`,
    "  font-style: normal;",
    "  font-display: swap;",
    `  font-weight: ${theme.font.weightRange};`,
    // 생성물(src/styles/generated/)에서 packages/ui/node_modules까지의 상대 경로. 빌드 도구가 묶음에 넣습니다.
    `  src: url('../../../node_modules/${theme.font.file}') format('woff2');`,
    "}",
    "",
    "/* primary 11단계, 기본 화면과 선명한 화면 (문서 11-13) */",
    ":root {",
    ...steps.map(([s, hex]) => `  --krds-color-light-primary-${s}: ${hex};`),
    ...hcSteps.map(([s, hex]) => `  --krds-color-high-contrast-primary-${s}: ${hex};`),
    ...(dangerSteps.length > 0 ? ["  /* danger 11단계, 기본 화면만 (앱 디자인 개편 4단계) */"] : []),
    ...dangerSteps.map(([s, hex]) => `  --krds-color-light-danger-${s}: ${hex};`),
    "  /* 글꼴과 자간 (문서 11-17) */",
    `  --krds-typo-font-type: ${fontFamily};`,
    `  --krds-letter-spacing-none: ${theme.font.letterSpacing};`,
    "}",
    "",
    "body {",
    "  letter-spacing: var(--krds-letter-spacing-none);",
    "}",
    "",
    "/* 배지: 고정 높이를 최소 높이로, 알약 모양 (문서 11-8, 11-13) */",
    ".krds-badge:not(.dot):not(.number) {",
    "  height: auto;",
    `  min-height: ${k(badge.minHeight)};`,
    `  border-radius: ${k(badge.radius)};`,
    "}",
    ".krds-badge.large:not(.dot):not(.number) {",
    `  min-height: ${k(badge.minHeightLarge)};`,
    "}",
    "",
    "/* 폰 화면 (문서 11-11, 11-13, 11-16, 11-17) */",
    `${mq} {`,
    "  .krds-badge:not(.dot):not(.number) {",
    `    padding: ${k(badge.mobile.paddingY)} ${k(badge.mobile.paddingX)};`,
    `    font-size: ${k(badge.mobile.fontSize)};`,
    "  }",
    "  .krds-btn {",
    ...entries(btn.paddingX).map(([size, tok]) => `    ${varDecl(k, `button--padding-x-${size}`, k(tok))}`),
    `    ${varDecl(k, "button--mobile-font-size-xsmall", k(btn.fontSizeXsmall))}`,
    `    font-weight: ${k(btn.fontWeight)};`,
    "  }",
    "  .krds-btn.text {",
    `    font-weight: ${k("font-weight-regular")};`,
    "  }",
    "  .krds-btn:not(.icon):not(.text) {",
    `    border-radius: ${k(btn.radius)};`,
    "  }",
    "}",
    "",
  ].join("\n");

  // ---------- cn-vars.css : 우리 부품의 변수 ----------
  const roles = entries(theme.colorRoles);
  const type = entries(theme.type);
  const card = theme.card;
  const cnVars = [
    HEADER,
    "",
    "/* 기본 화면: --krds-light-color-* 에 연결 (문서 11-1) */",
    ":root {",
    ...roles.map(([name, v]) => `  --cn-${name}: ${colorRef(v, "light")};`),
    `  --cn-line: ${k(theme.line.light)};`,
    "  --cn-card-border: var(--cn-divider);",
    `  --cn-elev: 0 ${k(card.shadow.y)} ${k(card.shadow.blur)} var(--cn-${card.shadow.color});`,
    `  --cn-card-radius: ${k(card.radius)};`,
    `  --cn-card-pad-y: ${k(card.paddingY)};`,
    `  --cn-card-pad-x: ${k(card.paddingX)};`,
    `  --cn-card-gap: ${k(card.gap)};`,
    ...type.map(([role, t]) => `  --cn-fs-${role}: ${k(t.pc)};`),
    "}",
    "",
    `${mq} {`,
    "  :root {",
    ...type.map(([role, t]) => `    --cn-fs-${role}: ${k(t.mobile)};`),
    "  }",
    "}",
    "",
    "/* 선명한 화면: 같은 이름의 --krds-high-contrast-color-* 에 연결. 그림자 대신 테두리 */",
    ":root[data-krds-mode=high-contrast] {",
    ...roles.map(([name, v]) => `  --cn-${name}: ${colorRef(v, "highContrast")};`),
    `  --cn-line: ${k(theme.line.highContrast)};`,
    "  --cn-card-border: var(--cn-border);",
    "  --cn-elev: none;",
    "}",
    "",
  ].join("\n");

  // ---------- tailwind-theme.css : Tailwind 테마를 위 변수에 연결 ----------
  const tw = theme.tailwind;
  const twTheme = [
    HEADER,
    "",
    "/* Tailwind 기본 팔레트·글자 크기·모서리·그림자는 끄고, 우리 이름만 둡니다. */",
    "@theme inline {",
    "  --color-*: initial;",
    "  --text-*: initial;",
    "  --radius-*: initial;",
    "  --shadow-*: initial;",
    `  --spacing: ${tw.spacing};`,
    "",
    ...roles.map(([name]) => `  --color-${name}: var(--cn-${name});`),
    "",
    ...type.map(([role]) => `  --text-${role}: var(--cn-fs-${role});`),
    "",
    "  --radius-card: var(--cn-card-radius);",
    ...entries(tw.radius).map(([name, tok]) => `  --radius-${name}: ${k(tok)};`),
    "",
    "  --shadow-card: var(--cn-elev);",
    "}",
    "",
  ].join("\n");

  if (missing.length > 0) {
    throw new Error(
      `KRDS ${theme.krdsVersion}에 없는 토큰 이름: ${[...new Set(missing)].join(", ")}. tokens/theme.json을 확인하세요.`,
    );
  }
  return { "theme-override.css": override, "cn-vars.css": cnVars, "tailwind-theme.css": twTheme };
}

/** KRDS 부품 변수 선언 한 줄 (이름도 KRDS에 있는지 확인) */
/** @param {(name: string) => string} k @param {string} name @param {string} value */
function varDecl(k, name, value) {
  k(name);
  return `--krds-${name}: ${value};`;
}

/** 감지 앱의 색 자원 파일(저장소 루트 기준 경로) */
export const DETECTOR_COLORS_PATH = "apps/detector-android/app/src/main/res/values/colors.xml";

/**
 * tokens/theme.json의 `detector` 절에서 감지 앱의 colors.xml을 만듭니다.
 * KRDS 변수 연결(var(--krds-…))을 끝까지 풀어 hex로 적고, theme.json이 덮어쓰는 primary·danger 단계를 먼저 반영합니다.
 * @param {any} theme tokens/theme.json의 내용
 * @param {string} [cssDir] KRDS CSS 폴더
 * @returns {string}
 */
export function generateDetectorColors(theme, cssDir = krdsCssDir()) {
  const css = readFileSync(join(cssDir, "token", "krds_tokens.css"), "utf8");
  /** @type {Map<string, string>} */
  const vars = new Map();
  for (const m of css.matchAll(/--krds-([A-Za-z0-9-]+)\s*:\s*([^;]+);/g)) vars.set(String(m[1]), String(m[2]).trim());
  // theme-override.css가 :root에서 덮어쓰는 값과 같게 맞춥니다.
  for (const group of ["primary", "danger"]) {
    for (const [step, hex] of Object.entries(theme[group] ?? {})) {
      if (!step.startsWith("$")) vars.set(`color-light-${group}-${step}`, String(hex));
    }
  }
  /** @param {string} name @param {string[]} [seen] */
  const resolve = (name, seen = []) => {
    const value = vars.get(name);
    if (value === undefined) throw new Error(`KRDS ${theme.krdsVersion}에 없는 토큰 이름: ${name}. tokens/theme.json의 detector를 확인하세요.`);
    if (seen.includes(name)) throw new Error(`KRDS 토큰 연결이 돌고 있습니다: ${[...seen, name].join(" → ")}`);
    const ref = /^var\(--krds-([A-Za-z0-9-]+)\)$/.exec(value);
    if (ref) return resolve(String(ref[1]), [...seen, name]);
    if (!/^#[0-9a-fA-F]{6}$/.test(value)) throw new Error(`hex 값이 아닙니다: ${name} = ${value}`);
    return value.toUpperCase();
  };
  const lines = Object.entries(theme.detector)
    .filter(([key]) => !key.startsWith("$"))
    .map(([name, role]) => {
      const token = String(role).startsWith("@") ? `color-light-${String(role).slice(1)}` : `light-color-${role}`;
      return `    <color name="${name}">${resolve(token)}</color>`;
    });
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    "<!--",
    "  자동 생성 파일입니다. 손으로 고치지 않습니다.",
    "  원본: packages/ui/tokens/theme.json (detector)  ·  다시 만들기: 루트에서 `pnpm tokens:build`",
    "-->",
    "<resources>",
    ...lines,
    "</resources>",
    "",
  ].join("\n");
}
