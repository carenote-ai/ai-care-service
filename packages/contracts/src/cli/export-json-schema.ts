// `json-schema/` 폴더의 파일을 다시 만듭니다. 사용: pnpm --filter @ai-care/contracts schemas
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { toJsonSchemas } from "../json-schema.js";

export const JSON_SCHEMA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "json-schema");

export function renderJsonSchemaFiles(): Record<string, string> {
  return Object.fromEntries(Object.entries(toJsonSchemas()).map(([name, schema]) => [`${name}.schema.json`, `${JSON.stringify(schema, null, 2)}\n`]));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(JSON_SCHEMA_DIR, { recursive: true });
  for (const file of readdirSync(JSON_SCHEMA_DIR)) if (file.endsWith(".schema.json")) rmSync(join(JSON_SCHEMA_DIR, file));
  const files = renderJsonSchemaFiles();
  for (const [file, text] of Object.entries(files)) writeFileSync(join(JSON_SCHEMA_DIR, file), text);
  console.log(`json-schema: ${Object.keys(files).length}개 파일을 썼습니다.`);
}
