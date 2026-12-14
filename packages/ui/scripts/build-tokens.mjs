#!/usr/bin/env node
// @ts-check
// tokens/theme.json → src/styles/generated/*.css
// 실행: 루트에서 `pnpm tokens:build`

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generatePhoneCss } from "./phone-css.mjs";
import { generate, readKrdsVarNames } from "./tokens.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const theme = JSON.parse(readFileSync(join(root, "tokens", "theme.json"), "utf8"));
const outDir = join(root, "src", "styles", "generated");
mkdirSync(outDir, { recursive: true });

const files = generate(theme, readKrdsVarNames());
for (const [name, content] of Object.entries(files)) {
  writeFileSync(join(outDir, name), content);
  console.log(`썼습니다: packages/ui/src/styles/generated/${name}`);
}

// 폰 규칙을 넓은 창에도 거는 파일(돌봄 앱 전용). 위에서 쓴 생성물과 components.css를 읽으므로 맨 뒤에 만듭니다.
for (const [name, content] of Object.entries(generatePhoneCss())) {
  writeFileSync(join(outDir, name), content);
  console.log(`썼습니다: packages/ui/src/styles/generated/${name}`);
}
