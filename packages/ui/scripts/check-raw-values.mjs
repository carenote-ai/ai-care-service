#!/usr/bin/env node
// @ts-check
// 직접 값 금지 검사 (#211 할 일 8).
// 화면 코드(apps/*/src)의 .ts·.tsx·.css에서 색·글자 크기를 직접 쓴 곳을 찾아 실패시킵니다.
// 사용: cn-check-raw-values <폴더>...   (각 앱의 `pnpm lint`가 `src`를 넘겨 부릅니다)

import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const ADVICE = "`packages/ui`의 부품이나 토큰 이름을 쓰세요";

const EXTENSIONS = new Set([".ts", ".tsx", ".css"]);

/**
 * @typedef {{ line: number, reason: string, text: string }} Finding
 */

/** @type {Array<{ reason: string, pattern: RegExp, only?: string[] }>} */
const RULES = [
  { reason: "hex 색", pattern: /(?<![\w&.])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/ },
  { reason: "rgb()·hsl() 색", pattern: /(?<![\w-])(?:rgba?|hsla?)\(/ },
  {
    reason: "Tailwind 임의값(px·rem·em·#)",
    pattern: /(?<![\w-])[a-z][\w-]*-\[[^\]\s]*(?:\d(?:px|rem|em)\b|#)[^\]\s]*\]/,
  },
  { reason: "KRDS 클래스(krds-)", pattern: /(?<![\w-])krds-[a-z]/ },
  {
    reason: "인라인 style의 색·글자 크기",
    pattern: /style=\{\{[^}]*\b(?:color|background|backgroundColor|borderColor|fill|stroke|fontSize)\s*:/,
    only: [".tsx"],
  },
  {
    reason: "CSS의 색·글자 크기 직접 값",
    pattern:
      /(?:^|[;{\s])(?:color|background|background-color|border-color|fill|stroke)\s*:\s*(?!\s*(?:var\(|(?:inherit|currentColor|transparent|none|initial|unset)\b))[^;}]+|(?:^|[;{\s])font-size\s*:\s*[^;}]*\d(?:px|rem|em|pt)\b/,
    only: [".css"],
  },
];

/**
 * 주석을 지웁니다. 줄 번호를 지키려고 줄바꿈은 남깁니다.
 * `//` 주석은 앞이 줄 처음이나 공백일 때만 봅니다(문자열 속 "https://"는 남김).
 * @param {string} src
 */
function stripComments(src) {
  const blank = (/** @type {string} */ s) => s.replace(/[^\n]/g, " ");
  return src.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|\s)\/\/[^\n]*/g, (m, lead) => lead + blank(m.slice(lead.length)));
}

/**
 * @param {string} source
 * @param {string} ext ".ts" | ".tsx" | ".css"
 * @returns {Finding[]}
 */
export function checkSource(source, ext) {
  const lines = stripComments(source).split("\n");
  const original = source.split("\n");
  /** @type {Finding[]} */
  const findings = [];
  lines.forEach((text, i) => {
    for (const rule of RULES) {
      if (rule.only && !rule.only.includes(ext)) continue;
      if (rule.pattern.test(text)) {
        findings.push({ line: i + 1, reason: rule.reason, text: (original[i] ?? "").trim() });
      }
    }
  });
  return findings;
}

/** @param {string} dir @returns {string[]} */
function listFiles(dir) {
  /** @type {string[]} */
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...listFiles(path));
    else if (EXTENSIONS.has(extname(name))) out.push(path);
  }
  return out;
}

/**
 * @param {string[]} dirs
 * @returns {Array<Finding & { file: string }>}
 */
export function checkDirs(dirs) {
  return dirs.flatMap((dir) =>
    listFiles(dir).flatMap((file) =>
      checkSource(readFileSync(file, "utf8"), extname(file)).map((f) => ({ ...f, file })),
    ),
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import("node:fs")).realpathSync(process.argv[1])) {
  const dirs = process.argv.slice(2);
  if (dirs.length === 0) {
    console.error("사용: cn-check-raw-values <폴더>...");
    process.exit(2);
  }
  const findings = checkDirs(dirs);
  for (const f of findings) {
    console.error(`${relative(process.cwd(), f.file)}:${f.line}: ${f.reason}을(를) 직접 썼습니다. ${ADVICE}.  ${f.text}`);
  }
  if (findings.length > 0) {
    console.error(`\n직접 값 ${findings.length}곳. 색·글자 크기·여백은 화면 코드에 직접 쓰지 않습니다(#211). ${ADVICE}.`);
    process.exit(1);
  }
  console.log(`직접 값 검사 통과: ${dirs.join(", ")}`);
}
