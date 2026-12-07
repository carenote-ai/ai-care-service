// 비상 기록(`AUDIT_FALLBACK` 서버 로그 줄)을 감사 로그로 옮기는 운영 스크립트 (명세 02 F-OPS-05, 이슈 #81).
// 운영팀이 서버 로그를 파일로 받아 14일 안에 실행합니다. 몇 번을 돌려도 `event_id`가 같은 줄은 한 줄입니다.
//
//   pnpm --filter @ai-care/api audit:import-fallback <로그 파일>...   (`-`는 표준 입력)
//   운영: node dist/db/import-audit-fallback.js <로그 파일>...
//
// 로그 파일은 줄마다 JSON인 공통 로거 출력입니다. 비상 기록이 아닌 줄은 건너뜁니다.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { createAuditLog, createLogger, importFallbackLines } from "@ai-care/shared";
import { createAuditStore } from "@ai-care/shared/db";
import { createDatabase } from "./client.js";

const log = createLogger({ service: "api-audit-import" });
const url = process.env.DB_URL;
const files = process.argv.slice(2);
if (!url || files.length === 0) {
  log.error("환경변수 DB_URL과 로그 파일 경로를 확인해 주세요", { usage: "audit:import-fallback <로그 파일>... (- 는 표준 입력)" });
  process.exit(1);
}

async function* readLines(paths: string[]): AsyncGenerator<string> {
  for (const path of paths) {
    const input = path === "-" ? process.stdin : createReadStream(path);
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      yield line;
    }
  }
}

async function collect(paths: string[]): Promise<string[]> {
  const lines: string[] = [];
  for await (const line of readLines(paths)) lines.push(line);
  return lines;
}

const database = createDatabase(url);
try {
  const audit = createAuditLog({ store: createAuditStore(database.db) });
  const summary = await importFallbackLines(await collect(files), audit);
  // 개인정보 값은 없습니다. 줄 번호와 틀린 칸 이름만 남깁니다.
  log.info("비상 기록을 감사 로그로 옮겼습니다", { ...summary });
  if (summary.invalid.length > 0) {
    log.warn("형식이 틀려 옮기지 못한 줄이 있습니다. 위 줄 번호를 확인해 주세요", { invalidLines: summary.invalid.length });
    process.exitCode = 1;
  }
} catch (err) {
  log.error("비상 기록을 옮기지 못했습니다", { err });
  process.exitCode = 1;
} finally {
  await database.close();
}
