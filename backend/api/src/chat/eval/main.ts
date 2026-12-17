import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig } from "@ai-care/shared";
import { createEmbedderFromEnv } from "@ai-care/shared/reports";
import { createChatLlmFromEnv } from "../llm.js";
import { loadChatEvalSet } from "./cases.js";
import { runChatEval } from "./run.js";
import { formatSummary } from "./score.js";

// `pnpm eval:chat` (이슈 #200). 챗봇 평가 세트를 한 번 돌려 다섯 지표를 출력합니다.
// 종료 코드: 0 통과, 1 수치 오류나 권한 밖 노출이 1건 이상, 2 실행 오류(DB 없음, 평가 세트 형식 오류 등).
//
// 기본은 가짜 임베딩·가짜 LLM이라 외부 호출이 없습니다. `EMBEDDING_PROVIDER`·`LLM_PROVIDER`를 `mock`이 아닌 값으로 주면
// 실제 임베딩·LLM(LiteLLM)을 씁니다. 그때도 개발 환경의 로컬 DB와 가상 데이터만 씁니다(`assertLocalDatabase`).
//   --cases <파일>  평가 세트(기본 eval/chat/cases.json)
//   --add <파일>    문항을 더할 파일(여러 번 가능). 예: eval/chat/failing-sample.json

const DEFAULT_CASES = fileURLToPath(new URL("../../../../../eval/chat/cases.json", import.meta.url));

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      cases: { type: "string" },
      add: { type: "string", multiple: true },
    },
  });
  // 로컬 `.env.example`의 `DB_URL`(로컬 Docker PostgreSQL)을 마지막으로 씁니다. 그 DB에는 쓰지 않고 옆에 임시 DB를 만듭니다.
  const databaseUrl = process.env.CHAT_EVAL_DB_URL ?? process.env.TEST_DB_URL ?? process.env.DB_URL;
  if (!databaseUrl) {
    console.error("CHAT_EVAL_DB_URL, TEST_DB_URL, DB_URL이 모두 없습니다. 로컬 PostgreSQL 주소를 주세요(임시 DB를 만들고 지웁니다).");
    return 2;
  }
  // `pnpm eval:chat`은 backend/api에서 돌아서, 상대 경로는 명령을 친 폴더(INIT_CWD) 기준으로 읽습니다.
  const fromCaller = (path: string) => resolve(process.env.INIT_CWD ?? process.cwd(), path);
  const set = await loadChatEvalSet(values.cases ? fromCaller(values.cases) : DEFAULT_CASES, (values.add ?? []).map(fromCaller));
  const { chat } = loadConfig();
  const isReal = (provider: string | undefined) => provider !== undefined && provider.trim() !== "" && provider.trim() !== "mock";
  const embedder = isReal(process.env.EMBEDDING_PROVIDER) ? createEmbedderFromEnv(process.env, { timeoutSec: chat.llm_timeout_sec }) : null;
  const llm = isReal(process.env.LLM_PROVIDER) ? createChatLlmFromEnv(process.env, { timeoutSec: chat.llm_timeout_sec }) : null;
  if (isReal(process.env.EMBEDDING_PROVIDER) && !embedder) {
    console.error("실제 임베딩 설정이 모자랍니다(LLM_BASE_URL, EMBEDDING_MODEL).");
    return 2;
  }
  if (isReal(process.env.LLM_PROVIDER) && !llm) {
    console.error("실제 LLM 설정이 모자랍니다(LLM_BASE_URL, LLM_MODEL 또는 LLM_CHAT_MODEL).");
    return 2;
  }
  const { summary, mode } = await runChatEval({
    set,
    databaseUrl,
    ...(embedder ? { embedder } : {}),
    ...(llm ? { llm } : {}),
  });
  console.log(formatSummary(summary, mode));
  return summary.isPassed ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 2;
  },
);
