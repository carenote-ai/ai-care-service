#!/usr/bin/env node
// @ts-check
// tokens/theme.json → src/styles/generated/*.css, 감지 앱의 res/values/colors.xml
// 실행: 루트에서 `pnpm tokens:build`

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generatePhoneCss } from "./phone-css.mjs";
import { DETECTOR_COLORS_PATH, generate, generateDetectorColors, readKrdsVarNames } from "./tokens.mjs";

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

// 감지 앱(Kotlin)은 CSS를 쓰지 못하므로 같은 원본에서 색 자원 파일을 만듭니다(이슈 #213).
const detectorPath = join(root, "..", "..", DETECTOR_COLORS_PATH);
writeFileSync(detectorPath, generateDetectorColors(theme));
console.log(`썼습니다: ${DETECTOR_COLORS_PATH}`);
