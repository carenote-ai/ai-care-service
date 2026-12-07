import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { JSON_SCHEMA_DIR, renderJsonSchemaFiles } from "./cli/export-json-schema.js";

describe("JSON Schema 내보내기", () => {
  const files = renderJsonSchemaFiles();

  it("json-schema/ 폴더의 파일이 최신이다 (다르면 `pnpm --filter @ai-care/contracts schemas`)", () => {
    const committed = readdirSync(JSON_SCHEMA_DIR).filter((file) => file.endsWith(".schema.json")).sort();
    expect(committed).toEqual(Object.keys(files).sort());
    for (const [file, text] of Object.entries(files)) expect(readFileSync(join(JSON_SCHEMA_DIR, file), "utf8"), file).toBe(text);
  });

  it("기기 이벤트·좌표·메시지·오류 코드·구조화 데이터가 들어 있다", () => {
    for (const name of ["device-event", "skeleton-clip", "queue-message", "ws-message", "error-code", "daily-report-content", "visit-log", "enums"]) {
      expect(files).toHaveProperty(`${name}.schema.json`);
    }
  });
});
