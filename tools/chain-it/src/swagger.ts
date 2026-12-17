import type { ExpectedPath } from "./expected-paths.js";

export const API_PREFIX = "/api/v1";

export interface PathCheckResult {
  missing: ExpectedPath[];
  pending: ExpectedPath[];
  found: number;
}

/** OpenAPI 문서의 경로 변수 이름은 라우트마다 다를 수 있어(`{id}`·`{incidentId}`) 이름을 지우고 비교합니다. */
export function normalizePath(path: string): string {
  return path.replace(/\{[^}]+\}/g, "{}").replace(/:[A-Za-z0-9_]+/g, "{}").replace(/\/+$/, "");
}

/** Swagger 문서(`/api/docs/json`)에 없는 기대 경로를 찾습니다. 병합 대기(`pendingIssue`) 경로는 따로 모읍니다. */
export function checkPaths(openapi: unknown, expected: readonly ExpectedPath[]): PathCheckResult {
  const present = new Set<string>();
  const paths = (openapi as { paths?: Record<string, Record<string, unknown>> } | null)?.paths;
  if (!paths || typeof paths !== "object") {
    throw new Error("Swagger 문서에 paths가 없습니다");
  }
  for (const [path, operations] of Object.entries(paths)) {
    for (const method of Object.keys(operations ?? {})) {
      present.add(`${method.toUpperCase()} ${normalizePath(path)}`);
    }
  }
  const result: PathCheckResult = { missing: [], pending: [], found: 0 };
  for (const item of expected) {
    if (present.has(`${item.method} ${normalizePath(API_PREFIX + item.path)}`)) {
      result.found += 1;
    } else if (item.pendingIssue !== undefined) {
      result.pending.push(item);
    } else {
      result.missing.push(item);
    }
  }
  return result;
}
