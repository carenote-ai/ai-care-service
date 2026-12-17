import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import type { DetectionConfig } from "../config/index.js";
import * as schema from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import { createEmbedderFromEnv } from "./embedding.js";
import { cleanupOldModelChunks, reindexReports } from "./index-handler.js";

/** `backend/worker`의 재색인 명령 본문. 인자는 `<모델 이름> [--cleanup]`이고 종료 코드를 돌려줍니다. */
export async function runReindexCommand(input: { argv: readonly string[]; env: NodeJS.ProcessEnv; config: DetectionConfig; logger: Logger }): Promise<number> {
  const { env, config, logger } = input;
  const [model, flag] = input.argv;
  if (!model || model.startsWith("--") || (flag !== undefined && flag !== "--cleanup")) {
    logger.error("사용법: node dist/reindex.js <모델 이름> [--cleanup]", {});
    return 1;
  }
  if (!env.DB_URL) {
    logger.error("환경변수를 확인해 주세요", { key: "DB_URL" });
    return 1;
  }
  const pool = new pg.Pool({ connectionString: env.DB_URL });
  try {
    const db = drizzle(pool, { schema });
    if (flag === "--cleanup") {
      logger.info("이전 모델 조각 삭제", { count: await cleanupOldModelChunks(db, model) });
      return 0;
    }
    const embedder = createEmbedderFromEnv(env, { timeoutSec: config.report.llm_timeout_sec, model });
    const pseudonymKey = env.PSEUDONYM_HMAC_KEY?.trim();
    if (!embedder || !pseudonymKey) {
      logger.error("환경변수를 확인해 주세요", { key: embedder ? "PSEUDONYM_HMAC_KEY" : "EMBEDDING_PROVIDER" });
      return 1;
    }
    const result = await reindexReports({ db, embedder, pseudonymKey, chunk: config.chat, logger });
    logger.info("재색인 끝", { indexed: result.indexed, failed: result.failed.length });
    return result.failed.length > 0 ? 1 : 0;
  } finally {
    await pool.end();
  }
}
