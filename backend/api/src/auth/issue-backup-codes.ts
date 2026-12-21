import type { Logger } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { errorKindOf } from "../users/first-admin.js";
import { issueBackupCodes } from "./backup-codes.service.js";

// 관리자 백업 코드 발급 명령 (명세 02 F-AUTH-12 1번, 이슈 #172). 진입점은 `src/db/issue-backup-codes.ts`입니다.
// 로컬: `pnpm --filter @ai-care/api admin:backup-codes <계정 ID>`
// 운영: api 파드 안에서 `kubectl exec -it <파드> -- node dist/db/issue-backup-codes.js <계정 ID>`(Job으로 돌리면 출력이 파드 로그로 수집됨. `README.md`)
//
// - 입력은 계정 ID(UUID) 하나입니다. 로그인 ID(이메일)는 받지 않아 셸 기록에 이메일이 남지 않습니다.
// - 코드 10개는 표준 출력에 한 번만 씁니다. 로그(공통 로거)에는 계정 ID·회차·폐기 개수만 남기고 코드는 남기지 않습니다.
// - 다시 돌리면 남아 있던 이전 코드는 모두 폐기됩니다.

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RunIssueBackupCodesOptions {
  /** 명령 인자(`process.argv.slice(2)`). 첫 값이 계정 ID */
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  logger: Logger;
  openDb: (url: string) => { db: NodePgDatabase<typeof schema>; close: () => Promise<void> };
  /** 코드를 보여 줄 곳. 진입점은 표준 출력 */
  write: (text: string) => void;
}

/** 명령 하나를 끝까지 돌리고 종료 코드(0 발급, 1 실패)를 돌려줍니다. */
export async function runIssueBackupCodes(options: RunIssueBackupCodesOptions): Promise<0 | 1> {
  const { args, env, logger, write } = options;
  const userId = args[0]?.trim() ?? "";
  if (!UUID_PATTERN.test(userId) || args.length !== 1) {
    logger.error("백업 코드를 발급하지 않았습니다. 인자로 관리자 계정 ID(UUID) 하나를 주세요");
    return 1;
  }
  if (!env.DB_URL?.trim()) {
    logger.error("백업 코드를 발급하지 않았습니다. 아래 환경변수가 비어 있습니다", { keys: ["DB_URL"] });
    return 1;
  }

  const { db, close } = options.openDb(env.DB_URL);
  try {
    const result = await issueBackupCodes({ db }, userId);
    if (result.status === "NOT_ADMIN") {
      logger.error("백업 코드를 발급하지 않았습니다. 활성 관리자 계정이 아닙니다", { userId });
      return 1;
    }
    write(
      [
        `관리자 백업 코드 ${result.codes.length}개 (계정 ${userId}, ${result.batchNo}회차)`,
        "지금 한 번만 보입니다. 종이 등 오프라인에 옮겨 적고 이 화면은 지우세요. 코드 하나는 한 번만 쓸 수 있습니다.",
        ...(result.revokedCount > 0 ? [`이전에 남아 있던 코드 ${result.revokedCount}개는 더는 쓸 수 없습니다.`] : []),
        "",
        ...result.codes.map((code, i) => `${String(i + 1).padStart(2, " ")}. ${code}`),
        "",
      ].join("\n"),
    );
    logger.info("관리자 백업 코드를 발급했습니다", { userId, batchNo: result.batchNo, issuedCount: result.codes.length, revokedCount: result.revokedCount });
    return 0;
  } catch (err) {
    logger.error("백업 코드를 발급하지 못했습니다", errorKindOf(err));
    return 1;
  } finally {
    await close();
  }
}
