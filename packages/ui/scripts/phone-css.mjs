// @ts-check
// 폰 너비(767px 이하)에만 걸린 규칙을 넓은 창(768px 이상)에도 걸리게 옮겨 적습니다.
// 돌봄 앱은 폰 앱이라 창이 넓어도 폰 값으로 보여야 합니다(관리자 웹은 PC 값을 그대로 씁니다).
// 결과물: src/styles/generated/phone-always-krds.css, phone-always.css — 돌봄 앱만 `@ai-care/ui/phone.css`로 불러옵니다.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * `@media (max-width: 767px) { ... }` 덩어리의 안쪽만 모읍니다. 다른 조건이 섞인 것은 건너뜁니다.
 * @param {string} css
 * @returns {string[]}
 */
export function extractPhoneBlocks(css) {
  const out = [];
  const re = /@media([^{]*)\{/g;
  let m;
  while ((m = re.exec(css))) {
    const prelude = (m[1] ?? "").replace(/\s+/g, " ").trim();
    let depth = 1;
    let i = re.lastIndex;
    for (; i < css.length && depth > 0; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}") depth--;
    }
    const isPhone = prelude.split(" and ").every((part) => part.trim() === "(max-width: 767px)");
    if (isPhone) out.push(css.slice(re.lastIndex, i - 1).trim());
    re.lastIndex = isPhone ? i : re.lastIndex;
  }
  return out;
}

const HEAD = "/* 생성물입니다. 직접 고치지 마세요. 원본의 `@media (max-width: 767px)` 규칙을 옮겨 적은 것 (`pnpm tokens:build`). */\n";
/** @param {string[]} blocks */
const wrap = (blocks) => `${HEAD}@media (min-width: 768px) {\n${blocks.join("\n")}\n}\n`;

export function generatePhoneCss() {
  const require = createRequire(import.meta.url);
  const krds = readFileSync(
    join(dirname(require.resolve("krds-uiux/package.json")), "resources", "css", "component", "output.css"),
    "utf8",
  ).replace(/\r/g, ""); // KRDS 원본은 줄 끝이 CRLF입니다. 생성물은 LF로 맞춥니다(저장소에는 LF로 들어감).
  const own = ["generated/theme-override.css", "generated/cn-vars.css", "krds-fixes.css", "components.css"]
    .map((name) => readFileSync(join(root, "src", "styles", name), "utf8"))
    .flatMap(extractPhoneBlocks);
  return {
    "phone-always-krds.css": wrap(extractPhoneBlocks(krds)),
    "phone-always.css": wrap(own),
  };
}
