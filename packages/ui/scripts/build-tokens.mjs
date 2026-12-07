#!/usr/bin/env node
// @ts-check
// tokens/theme.json → src/styles/generated/*.css
// 실행: 루트에서 `pnpm tokens:build`

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
