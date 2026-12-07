// 테스트에서 저장소의 문서를 읽는 도우미. 빌드 결과에는 넣지 않습니다(tsconfig.build.json의 exclude).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export function readRepoFile(...parts: string[]): string {
  return readFileSync(join(REPO_ROOT, ...parts), "utf8").replaceAll("\r\n", "\n");
}

/** `### 제목`으로 시작하는 절의 본문(다음 `#` 제목 전까지). */
export function section(markdown: string, headingStartsWith: string): string {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => /^#{2,4} /.test(line) && line.replace(/^#+ /, "").startsWith(headingStartsWith));
  if (start < 0) throw new Error(`절을 찾지 못했습니다: ${headingStartsWith}`);
  const end = lines.findIndex((line, index) => index > start && /^#{2,4} /.test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
}

/** 마크다운 표의 데이터 행을 칸 배열로. 머리 행과 구분선은 뺍니다. */
export function tableRows(markdown: string): string[][] {
  const rows = markdown.split("\n").filter((line) => line.startsWith("|"));
  return rows
    .slice(2)
    .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
}

/** 칸 안의 `UPPER_SNAKE` 값을 순서대로. */
export function codeValues(cell: string): string[] {
  return [...cell.matchAll(/`([A-Z][A-Z0-9_]*)`/g)].map((match) => match[1] as string);
}

/** 키 하나를 뺀 사본. */
export function without<T extends object>(value: T, key: keyof T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== key)) as Partial<T>;
}
