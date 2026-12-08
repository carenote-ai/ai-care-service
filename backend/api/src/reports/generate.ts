import { randomUUID } from "node:crypto";
import { schema } from "@ai-care/shared/db";
import { enqueueDailyReport } from "@ai-care/shared/reports";
import type { Outbox } from "@ai-care/shared/queue";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

// 일일 리포트 만들기 명령의 본체 (이슈 #116 중간발표 범위 1번). 대상자 번호와 날짜를 받아 `REPORT_GENERATE`를 보고서 큐에 넣습니다.
// 정해진 시각 실행·보충(#153)은 같은 `enqueueDailyReport`를 부릅니다. 이 명령은 시연 때 사람이 부릅니다.

export class GenerateArgsError extends Error {}

export interface GenerateArgs {
  recipientCode: string;
  date: string;
  revision: number;
}

const USAGE = "사용법: pnpm --filter @ai-care/api report:generate -- --recipient <대상자 번호> --date <YYYY-MM-DD> [--revision <판 번호>]";

/** `--recipient`, `--date`, `--revision` 값을 읽습니다. `pnpm`이 넘기는 `--`는 건너뜁니다. */
export function parseGenerateArgs(argv: readonly string[]): GenerateArgs {
  const values = new Map<string, string>();
  const args = argv.filter((arg) => arg !== "--");
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    const match = /^--(recipient|date|revision)(?:=(.*))?$/.exec(arg);
    if (!match) {
      throw new GenerateArgsError(`알 수 없는 인자입니다: ${arg}\n${USAGE}`);
    }
    const value = match[2] ?? args[++index];
    if (value === undefined || value.startsWith("--")) {
      throw new GenerateArgsError(`--${match[1]} 값이 없습니다.\n${USAGE}`);
    }
    values.set(match[1] as string, value);
  }
  const recipientCode = values.get("recipient");
  const date = values.get("date");
  if (!recipientCode || !date) {
    throw new GenerateArgsError(`--recipient와 --date가 필요합니다.\n${USAGE}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    throw new GenerateArgsError(`--date는 YYYY-MM-DD 형식이어야 합니다.\n${USAGE}`);
  }
  const revision = values.has("revision") ? Number(values.get("revision")) : 1;
  if (!Number.isInteger(revision) || revision < 1) {
    throw new GenerateArgsError(`--revision은 1 이상의 정수여야 합니다.\n${USAGE}`);
  }
  return { recipientCode, date, revision };
}

export async function generateDailyReport(
  deps: { db: NodePgDatabase<typeof schema>; outbox: Outbox },
  args: GenerateArgs,
): Promise<{ recipientId: string; idempotencyKey: string; traceId: string }> {
  const [recipient] = await deps.db
    .select({ id: schema.recipients.id })
    .from(schema.recipients)
    .where(eq(schema.recipients.recipientCode, args.recipientCode))
    .limit(1);
  if (!recipient) {
    throw new GenerateArgsError("대상자 번호에 맞는 대상자가 없습니다.");
  }
  const traceId = randomUUID();
  const { idempotencyKey } = await enqueueDailyReport(deps.outbox, { recipientId: recipient.id, date: args.date, revision: args.revision, traceId });
  return { recipientId: recipient.id, idempotencyKey, traceId };
}
