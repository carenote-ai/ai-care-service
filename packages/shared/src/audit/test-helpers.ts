// 감사 로그 시험 도우미. 저장소는 `event_id` 유일 제약만 흉내 냅니다(실제 DB 동작은 `db/audit-store.db.test.ts`).
import { randomUUID } from "node:crypto";
import { createLogger } from "../logger.js";
import type { AuditRow, AuditStore } from "./log.js";

export class MemoryAuditStore implements AuditStore {
  readonly rows: AuditRow[] = [];
  /** 참이면 저장이 실패합니다(저장을 막은 상태). */
  failing = false;
  /** 참이면 저장이 끝나지 않습니다(느린 DB). `releaseHung()`으로 늦게 끝낼 수 있습니다. */
  hanging = false;
  private pending: Array<() => void> = [];

  async insertMany(rows: AuditRow[]): Promise<string[]> {
    if (this.failing) {
      throw new Error("저장 실패(시험)");
    }
    if (this.hanging) {
      await new Promise<void>((resolve) => this.pending.push(resolve));
    }
    const inserted: string[] = [];
    for (const row of rows) {
      if (!this.rows.some((r) => r.eventId === row.eventId)) {
        this.rows.push(row);
        inserted.push(row.eventId);
      }
    }
    return inserted;
  }

  releaseHung(): void {
    this.hanging = false;
    for (const resolve of this.pending.splice(0)) resolve();
  }
}

export function collectLogger() {
  const lines: string[] = [];
  const logger = createLogger({ service: "test", write: (line) => void lines.push(line) });
  return { logger, lines, records: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

export const uuid = () => randomUUID();
