import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AuditActorType } from "../db/schema/values.js";
import { type AuditAction, isAuditAction, targetTypeOf } from "./actions.js";
import { sanitizeDetail } from "./pii.js";

// 감사 로그 기록 함수 (명세 02 F-OPS-05, 이슈 #81).
// - 다른 모듈은 이 함수로만 감사 로그를 남깁니다. 수정·삭제 함수는 두지 않습니다(표에도 DB 트리거가 막음, #79).
// - 한 줄은 `event_id`(유일) 하나입니다. 같은 `event_id`로 다시 부르면 두 번째는 저장하지 않습니다.
// - 개인정보 값은 `detail`에 넣을 수 없습니다(pii.ts).

export type AuditActor = { type: "USER" | "DEVICE"; id: string } | { type: "SYSTEM" };

/** `audit_logs.result`. 명세는 값 목록을 정하지 않았습니다. `[제안]` */
export type AuditResult = "SUCCESS" | "FAILURE";

export interface AuditEntryInput {
  action: AuditAction;
  /** 누가. 자동 신고의 주소 복호화처럼 서버가 스스로 하는 동작은 `{ type: "SYSTEM" }`입니다. */
  actor: AuditActor;
  /** 대상 ID(UUID). 대상 종류는 동작 코드로 정해집니다. 설정 조회처럼 대상이 없으면 생략합니다. */
  targetId?: string | null;
  result: AuditResult;
  /** 개인정보 값 없이 ID·개수 같은 값만 넣습니다. */
  detail?: Record<string, unknown>;
  /** 본 시각. 생략하면 지금입니다. 서버 없이 본 기록처럼 나중에 올리는 것은 본 시각을 넘깁니다. */
  occurredAt?: Date;
  /** 같은 동작을 두 번 올려도 한 줄이 되게 하는 키. 생략하면 새로 만듭니다. 비상 기록과 서버 없이 본 기록은 처음 만든 값을 씁니다. */
  eventId?: string;
  traceId?: string | null;
  /** 참이면 "늦게 기록됨"으로 `detail`에 표시합니다(F-OPS-05). */
  late?: boolean;
}

/** `audit_logs`에 넣는 한 줄 */
export interface AuditRow {
  eventId: string;
  actorType: z.infer<typeof AuditActorType>;
  actorId: string | null;
  action: AuditAction;
  targetType: string;
  targetId: string | null;
  result: AuditResult;
  detail: Record<string, unknown>;
  occurredAt: Date;
  traceId: string | null;
}

/** 저장소. 새 줄을 넣는 일만 합니다. 같은 `event_id`가 이미 있으면 넣지 않고, 새로 넣은 `event_id`만 돌려줍니다. */
export interface AuditStore {
  insertMany(rows: AuditRow[]): Promise<string[]>;
}

export interface AuditWriteResult {
  eventId: string;
  /** 거짓이면 같은 `event_id`가 이미 있어 저장하지 않았습니다. */
  inserted: boolean;
}

export interface AuditLog {
  record(entry: AuditEntryInput): Promise<AuditWriteResult>;
  /** 일괄 처리(일괄 승인 등)도 건별로 한 줄씩 남깁니다. 한 번에 저장하며, 실패하면 모두 저장하지 않습니다. */
  recordMany(entries: readonly AuditEntryInput[]): Promise<AuditWriteResult[]>;
}

export interface AuditLogOptions {
  store: AuditStore;
  /** 시험에서 시각을 고정할 때 씁니다. */
  now?: () => Date;
  newEventId?: () => string;
}

export class AuditInputError extends Error {
  constructor(readonly field: string, readonly reason: string) {
    super(`감사 로그 입력을 확인해 주세요: ${field} (${reason})`);
    this.name = "AuditInputError";
  }
}

const uuid = z.uuid();

function requireUuid(field: string, value: string): string {
  if (!uuid.safeParse(value).success) {
    throw new AuditInputError(field, "UUID가 아닙니다");
  }
  return value;
}

/** 입력을 검사해 저장할 한 줄로 바꿉니다. 개인정보가 보이면 던집니다. */
export function toAuditRow(entry: AuditEntryInput, now: Date, newEventId: () => string = randomUUID): AuditRow {
  if (!isAuditAction(entry.action)) {
    throw new AuditInputError("action", "모르는 동작 코드입니다");
  }
  const actorType = AuditActorType.parse(entry.actor.type);
  const actorId = entry.actor.type === "SYSTEM" ? null : requireUuid("actor.id", entry.actor.id);
  const targetId = entry.targetId == null ? null : requireUuid("targetId", entry.targetId);
  const eventId = entry.eventId === undefined ? newEventId() : requireUuid("eventId", entry.eventId);
  const occurredAt = entry.occurredAt ?? now;
  if (Number.isNaN(occurredAt.getTime())) {
    throw new AuditInputError("occurredAt", "시각이 아닙니다");
  }
  const detail = sanitizeDetail(entry.detail);
  if (entry.late) {
    detail.lateRecorded = true;
    detail.lateRecordedAt = now.toISOString();
  }
  return {
    eventId,
    actorType,
    actorId,
    action: entry.action,
    targetType: targetTypeOf(entry.action),
    targetId,
    result: entry.result,
    detail,
    occurredAt,
    traceId: entry.traceId ?? null,
  };
}

export function createAuditLog(options: AuditLogOptions): AuditLog {
  const now = options.now ?? (() => new Date());

  async function write(entries: readonly AuditEntryInput[]): Promise<AuditWriteResult[]> {
    if (entries.length === 0) {
      return [];
    }
    const at = now();
    // 입력 검사는 저장 전에 모두 끝냅니다. 한 건이라도 틀리면 아무것도 저장하지 않습니다.
    const rows = entries.map((entry) => toAuditRow(entry, at, options.newEventId));
    const insertedIds = new Set(await options.store.insertMany(rows));
    const seen = new Set<string>();
    return rows.map((row) => {
      const first = !seen.has(row.eventId);
      seen.add(row.eventId);
      return { eventId: row.eventId, inserted: first && insertedIds.has(row.eventId) };
    });
  }

  return {
    record: async (entry) => (await write([entry]))[0] as AuditWriteResult,
    recordMany: (entries) => write(entries),
  };
}
