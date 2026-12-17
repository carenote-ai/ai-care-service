import { createLogger, loadConfigForStartup } from "@ai-care/shared";
import { runReindexCommand } from "@ai-care/shared/reports";

// 임베딩 모델 교체용 전체 재색인 (명세 08 F-CHAT-01 8번, 이슈 #165). 순서:
//   1. `node dist/reindex.js <새 모델>`  — 새 모델 조각을 이전 조각 옆에 넣음(검색은 그동안 이전 모델)
//   2. `EMBEDDING_MODEL`을 새 모델로 바꿔 배포
//   3. `node dist/reindex.js <새 모델>`  — 1과 2 사이에 승인·전달된 보고서를 채움
//   4. `node dist/reindex.js <새 모델> --cleanup` — 새 조각이 있는 대상의 이전 모델 조각을 지움
// 필요한 환경변수: `DB_URL`, `EMBEDDING_PROVIDER`(과 LiteLLM 주소·키), `PSEUDONYM_HMAC_KEY`

const logger = createLogger({ service: "worker" });
process.exitCode = await runReindexCommand({ argv: process.argv.slice(2), env: process.env, config: loadConfigForStartup(logger), logger });
