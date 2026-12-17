import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// LLM은 정기 워커의 보고서 큐 처리와 API의 챗봇 모듈만 부릅니다 (명세 04 F-RPT-02 1번, 이슈 #115).
// 챗봇 모듈(`backend/api/src/chat/`)은 F-CHAT-03의 예외입니다(`[팀장 결정 12/4]`, 부록 B 124번, 이슈 #167).
// 긴급 워커·DLQ 처리기·API의 다른 모듈이 LLM 호출 코드를 가져다 쓰면 이 시험이 실패합니다.
//
// 막는 대상은 이름 목록으로 적지 않고 찾습니다: `packages/shared/src`에서 `documents/llm.ts`를 (건너서라도) 가져다 쓰는 파일이 "LLM 코드"이고,
// 패키지 입구(`@ai-care/shared/documents` 등)가 그 파일에서 내보내는 이름을 쓰면 위반입니다. 같은 입구의 다른 이름(PDF 검사, 저장소 등)은 써도 됩니다.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const SHARED = "packages/shared/src";
const LLM_MODULE = `${SHARED}/documents/llm.ts`;
/** LLM 코드를 둘 수 있는 공통 폴더. 체인·큐·알림 등 다른 폴더의 파일은 LLM 코드를 가져다 쓸 수 없습니다. */
const ALLOWED_SHARED = [`${SHARED}/documents/`, `${SHARED}/reports/`];
/** LLM 코드를 쓸 수 있는 서버 파일: 정기 워커의 보고서 큐 처리 */
const ALLOWED_BACKEND = ["backend/worker/src/report-queue.ts"];
/** LLM 코드를 쓸 수 있는 서버 폴더: API의 챗봇 모듈(#167). 이 폴더 밖의 API 파일은 챗봇 모듈을 거쳐서도 LLM 코드를 쓸 수 없습니다. */
const ALLOWED_BACKEND_DIRS = ["backend/api/src/chat/"];
/** 챗봇 모듈을 조립하는 API 입구 파일. 챗봇 모듈을 가져다 쓸 수는 있고, LLM 공통 함수를 직접 가져다 쓰면 위반입니다. */
const API_WIRING = ["backend/api/src/main.ts", "backend/api/src/app.ts"];
const isAllowedBackend = (path: string): boolean => ALLOWED_BACKEND.includes(path) || ALLOWED_BACKEND_DIRS.some((dir) => path.startsWith(dir));

function readSources(): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name !== "node_modules" && name !== "dist") walk(path);
      } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
        files.set(relative(ROOT, path).replaceAll("\\", "/"), readFileSync(path, "utf8"));
      }
    }
  };
  for (const dir of ["backend/api/src", "backend/worker/src", "backend/dlq-handler/src", SHARED]) walk(join(ROOT, dir));
  return files;
}

interface Link {
  /** 가리키는 파일 */
  target: string;
  /** 가져오거나 내보내는 원래 이름. `*`는 전부(`import *`, `export *`, `import()`) */
  names: string[];
  /** `export … from`이면 내보낼 때의 이름(`names`와 같은 순서), 아니면 `null` */
  exportedAs: string[] | null;
}

const resolve = (path: string, from: string): string => {
  if (from === "@ai-care/shared") return `${SHARED}/index.ts`;
  if (from.startsWith("@ai-care/shared/")) return `${SHARED}/${from.slice("@ai-care/shared/".length)}/index.ts`;
  return from.startsWith(".") ? posix.join(posix.dirname(path), from).replace(/\.js$/, ".ts") : from;
};

/** 파일의 import·export … from·import() 전부. 주석과 문자열 속 글자는 세지 않습니다. */
function linksOf(path: string, source: string): Link[] {
  const links: Link[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) && !clause.name ? clause.namedBindings.elements : null;
      links.push({ target: resolve(path, node.moduleSpecifier.text), names: named ? named.map((el) => (el.propertyName ?? el.name).text) : ["*"], exportedAs: null });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const elements = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : null;
      links.push({
        target: resolve(path, node.moduleSpecifier.text),
        names: elements ? elements.map((el) => (el.propertyName ?? el.name).text) : ["*"],
        exportedAs: elements ? elements.map((el) => el.name.text) : ["*"],
      });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      links.push({ target: resolve(path, node.arguments[0].text), names: ["*"], exportedAs: null });
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest));
  return links;
}

/** 규칙을 어긴 곳을 `파일: 이름` 목록으로 돌려줍니다. */
function findViolations(files: ReadonlyMap<string, string>): string[] {
  const links = new Map([...files].map(([path, source]) => [path, linksOf(path, source)]));
  // 파일마다 "LLM 코드인 이름". 일반 파일이 LLM 코드를 하나라도 쓰면 파일 전체(`*`)가 LLM 코드이고, 다시 내보내는 파일(index.ts)은 이름별로 나눕니다.
  const llmNames = new Map<string, Set<string>>([[LLM_MODULE, new Set(["*"])]]);
  const badNames = (link: Link): string[] => {
    const bad = llmNames.get(link.target);
    return bad ? link.names.filter((name) => bad.has("*") || name === "*" || bad.has(name)) : [];
  };
  for (let isChanged = true; isChanged; ) {
    isChanged = false;
    for (const [path, list] of links) {
      if (!path.startsWith(SHARED) && !ALLOWED_BACKEND_DIRS.some((dir) => path.startsWith(dir))) continue;
      const names = llmNames.get(path) ?? new Set<string>();
      const before = names.size;
      for (const link of list) {
        const bad = badNames(link);
        const { exportedAs } = link;
        if (exportedAs) {
          link.names.forEach((name, i) => bad.includes(name) && names.add(exportedAs[i] as string));
        } else if (bad.length > 0) {
          names.add("*");
        }
      }
      if (names.size > before) {
        llmNames.set(path, names);
        isChanged = true;
      }
    }
  }

  const found: string[] = [];
  for (const [path, list] of links) {
    if (isAllowedBackend(path) || ALLOWED_SHARED.some((dir) => path.startsWith(dir))) continue;
    const checked = API_WIRING.includes(path) ? list.filter((link) => !ALLOWED_BACKEND_DIRS.some((dir) => link.target.startsWith(dir))) : list;
    found.push(...checked.flatMap(badNames).map((name) => `${path}: ${name}`));
    // 공통 함수를 거치지 않고 LLM 주소로 직접 부르는 코드
    if (/LLM_BASE_URL|\/chat\/completions/.test(files.get(path) as string)) {
      found.push(`${path}: LLM 주소 직접 사용`);
    }
  }
  return found.sort();
}

describe("LLM 호출 코드는 보고서 큐 워커와 API 챗봇 모듈만 가져다 쓴다 (#115, #167)", () => {
  const sources = readSources();
  const withCode = (path: string, code: string) => findViolations(new Map([...sources, [path, `${sources.get(path) ?? ""}\n${code}`]]));

  it("지금 코드에 위반이 없다", () => {
    for (const path of [LLM_MODULE, ...ALLOWED_BACKEND, "backend/api/src/chat/llm.ts", "backend/api/src/chat/chat.service.ts"]) {
      expect(sources.has(path), path).toBe(true);
    }
    expect(findViolations(sources)).toEqual([]);
  });

  it.each([
    ["backend/api/src/documents/documents.service.ts", 'import { createLlmFromEnv } from "@ai-care/shared/documents";', "createLlmFromEnv"],
    ["backend/api/src/reports/new.ts", 'import { extractWithRetry as run } from "@ai-care/shared/documents";', "extractWithRetry"],
    ["backend/api/src/reports/new.ts", 'import { generateDailyReport } from "@ai-care/shared/reports";', "generateDailyReport"],
    ["backend/api/src/reports/new.ts", 'import { createDailyReportHandler } from "@ai-care/shared/reports";', "createDailyReportHandler"],
    ["backend/api/src/reports/new.ts", 'import * as documents from "@ai-care/shared/documents";', "*"],
    ["backend/api/src/reports/new.ts", 'const run = () => import("@ai-care/shared/reports");', "*"],
    ["backend/api/src/reports/new.ts", "const url = process.env.LLM_BASE_URL;", "LLM 주소 직접 사용"],
    ["backend/worker/src/main.ts", 'import { createOpenAiLlm } from "@ai-care/shared/documents";', "createOpenAiLlm"],
    ["backend/dlq-handler/src/main.ts", 'import { createOpenAiLlm } from "@ai-care/shared/documents";', "createOpenAiLlm"],
    // API의 다른 모듈이 챗봇 모듈을 거쳐 LLM 코드를 가져다 쓰는 경우(#167)
    ["backend/api/src/incidents/new.ts", 'import { createChatLlmFromEnv } from "../chat/llm.js";', "createChatLlmFromEnv"],
    ["backend/api/src/incidents/new.ts", 'import { createChatService } from "../chat/chat.service.js";', "createChatService"],
    ["backend/api/src/incidents/new.ts", 'import { createLlmFromEnv } from "@ai-care/shared/documents";', "createLlmFromEnv"],
    ["backend/worker/src/emergency.ts", 'import { createChatLlmFromEnv } from "../../api/src/chat/llm.js";', "createChatLlmFromEnv"],
    ["backend/dlq-handler/src/main.ts", 'import { createLlmFromEnv } from "@ai-care/shared/documents";', "createLlmFromEnv"],
    // 긴급 경로의 공통 폴더가 직접, 또는 다른 폴더를 거쳐 가져다 쓰는 경우
    [`${SHARED}/escalation/new.ts`, 'import { createOpenAiLlm } from "../documents/llm.js";', "createOpenAiLlm"],
    [`${SHARED}/escalation/new.ts`, 'import { generateDailyReport } from "../reports/index.js";', "generateDailyReport"],
  ])("%s에 들어오면 찾아낸다: %s", (path, code, name) => {
    expect(withCode(path, code)).toContain(`${path}: ${name}`);
  });

  it("챗봇 모듈 안에서는 LLM 코드를 써도 된다 (#167)", () => {
    expect(withCode("backend/api/src/chat/new.ts", 'import { createLlmFromEnv, withGuardrail } from "@ai-care/shared/documents";')).toEqual([]);
  });

  it("API 입구(main.ts·app.ts)는 챗봇 모듈을 조립할 수 있지만 LLM 공통 함수를 직접 쓰면 찾아낸다", () => {
    expect(withCode("backend/api/src/main.ts", 'import { createChatLlmFromEnv as again } from "./chat/llm.js";')).toEqual([]);
    expect(withCode("backend/api/src/main.ts", 'import { createLlmFromEnv } from "@ai-care/shared/documents";')).toContain("backend/api/src/main.ts: createLlmFromEnv");
    expect(withCode("backend/api/src/new.ts", 'import { chatRoutes } from "./chat/chat.routes.js";')).toContain("backend/api/src/new.ts: chatRoutes");
  });

  it("같은 입구의 다른 함수(PDF 검사·저장소·보고서 등록)는 써도 된다", () => {
    const code = 'import { inspectPdf, createS3DocumentStorage } from "@ai-care/shared/documents";\nimport { enqueueDailyReport } from "@ai-care/shared/reports";';
    expect(withCode("backend/api/src/reports/new.ts", code)).toEqual([]);
  });
});
