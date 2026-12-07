import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AuditActorType } from "../db/schema/values.js";
import type { Logger } from "../logger.js";
import { type EmergencyAuditAction, isEmergencyAuditAction } from "./actions.js";
import { type AuditEntryInput, type AuditLog, AuditInputError, toAuditRow } from "./log.js";

// 비상 기록 (명세 02 F-OPS-05, 이슈 #81 할 일 4번). 비상 기록 규칙은 "보안 확인 전"입니다(회의1202 30번).
//
// 사건 대응 화면(`ST-020`)의 주소·전화번호·실시간 열람은 "권한 검사 → 주소 복호화 → 감사 로그 저장" 순입니다.
// 감사 로그 저장을 한 번 시도해 제한 시간 안에 되지 않으면 서버 로그에 `AUDIT_FALLBACK` 한 줄을 남기고 결과를 돌려줍니다.
// - 권한 검사가 실패하면 예외를 그대로 던집니다. 비상 기록으로 우회해 보여 주지 않습니다.
// - 관리자 화면의 동작은 비상 기록을 쓸 수 없습니다(`EmergencyAuditAction`에 없음). 저장이 실패하면 그대로 실패합니다.
// - 사건 진행 중과 조치 뒤 60분(연장 포함)에만 쓰는 것은 부르는 쪽(서비스 계층)이 정합니다.

/** 서버 로그의 `msg`. 비상 기록 줄을 찾는 고정 표시입니다. */
export const AUDIT_FALLBACK = "AUDIT_FALLBACK";

export interface EmergencyAuditEntry
  extends Omit<AuditEntryInput, "action" | "result" | "eventId" | "occurredAt" | "late"> {
  action: EmergencyAuditAction;
}

export interface WithEmergencyAuditOptions<T> {
  audit: AuditLog;
  logger: Logger;
  entry: EmergencyAuditEntry;
  /**
   * 감사 로그 저장을 기다리는 시간(밀리초). 명세는 2초이고 설정 `audit.fallback_save_timeout_sec`(초)에 있습니다.
   * 부르는 쪽이 설정 값에 1000을 곱해 넘기며, 코드에 기본값을 두지 않습니다.
   */
  timeoutMs: number;
  /** 권한 검사. 통과하지 못하면 던져야 합니다. 던지면 `run`과 저장은 하지 않고 그 예외를 그대로 던집니다. */
  authorize: () => void | Promise<void>;
  /** 보여 줄 값을 만드는 동작(주소 복호화 등). 던지면 보여 줄 것이 없으므로 저장 없이 그대로 던집니다. */
  run: () => T | Promise<T>;
  now?: () => Date;
}

type SaveOutcome = "SAVED" | "FAILED" | "TIMEOUT";

function saveWithTimeout(save: Promise<unknown>, timeoutMs: number): Promise<SaveOutcome> {
  return new Promise<SaveOutcome>((resolve) => {
    const timer = setTimeout(() => resolve("TIMEOUT"), timeoutMs);
    save.then(
      () => {
        clearTimeout(timer);
        resolve("SAVED");
      },
      () => {
        clearTimeout(timer);
        resolve("FAILED");
      },
    );
  });
}

export async function withEmergencyAudit<T>(options: WithEmergencyAuditOptions<T>): Promise<T> {
  const { audit, logger, entry, timeoutMs } = options;
  const now = options.now ?? (() => new Date());
  if (!isEmergencyAuditAction(entry.action)) {
    throw new AuditInputError("action", "비상 기록을 쓸 수 없는 동작입니다");
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new AuditInputError("timeoutMs", "0보다 큰 값이어야 합니다");
  }
  const eventId = randomUUID();
  // 입력 오류(개인정보가 든 detail 등)는 권한 검사 전에 코드 오류로 드러나게 합니다.
  toAuditRow({ ...entry, result: "SUCCESS", eventId }, now());

  await options.authorize();
  const value = await options.run();

  const occurredAt = now();
  const outcome = await saveWithTimeout(audit.record({ ...entry, result: "SUCCESS", eventId, occurredAt }), timeoutMs);
  if (outcome !== "SAVED") {
    // 개인정보 값은 넣지 않습니다. 이 줄을 운영 스크립트가 감사 로그로 옮깁니다.
    logger.error(AUDIT_FALLBACK, {
      traceId: entry.traceId ?? undefined,
      eventId,
      actorType: entry.actor.type,
      actorId: entry.actor.type === "SYSTEM" ? null : entry.actor.id,
      action: entry.action,
      targetId: entry.targetId ?? null,
      occurredAt: occurredAt.toISOString(),
    });
  }
  return value;
}

// ---- 비상 기록 줄 읽기 (옮기기 스크립트가 씁니다) ----

const fallbackLineSchema = z.object({
  msg: z.literal(AUDIT_FALLBACK),
  eventId: z.uuid(),
  actorType: AuditActorType,
  actorId: z.uuid().nullable(),
  action: z.string().refine(isEmergencyAuditAction, "비상 기록을 쓸 수 없는 동작입니다"),
  targetId: z.uuid(),
  occurredAt: z.iso.datetime({ offset: true }),
  traceId: z.string().min(1).nullable().optional(),
});

export type FallbackLineParse =
  /** 비상 기록 줄이 아님(다른 로그 줄이거나 JSON이 아님) */
  | { kind: "skip" }
  /** 비상 기록 줄인데 형식이 틀림. 값은 담지 않고 어느 칸이 틀렸는지만 알려 줍니다. */
  | { kind: "invalid"; reason: string }
  | { kind: "entry"; entry: AuditEntryInput };

/** 서버 로그 한 줄을 감사 로그 입력으로 바꿉니다. 옮긴 사실("늦게 기록됨")은 `late`로 표시합니다. */
export function parseFallbackLine(line: string): FallbackLineParse {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return { kind: "skip" };
  }
  if (typeof json !== "object" || json === null || (json as { msg?: unknown }).msg !== AUDIT_FALLBACK) {
    return { kind: "skip" };
  }
  const parsed = fallbackLineSchema.safeParse(json);
  if (!parsed.success) {
    return { kind: "invalid", reason: parsed.error.issues.map((i) => i.path.join(".") || "(줄)").join(", ") };
  }
  const f = parsed.data;
  if ((f.actorType === "SYSTEM") !== (f.actorId === null)) {
    return { kind: "invalid", reason: "actorId" };
  }
  const actor = f.actorType === "SYSTEM" || f.actorId === null ? { type: "SYSTEM" as const } : { type: f.actorType, id: f.actorId };
  return {
    kind: "entry",
    entry: {
      action: f.action as EmergencyAuditAction,
      actor,
      targetId: f.targetId,
      // 비상 기록은 권한 검사를 통과해 보여 준 열람에만 남습니다.
      result: "SUCCESS",
      eventId: f.eventId,
      occurredAt: new Date(f.occurredAt),
      traceId: f.traceId ?? null,
      late: true,
    },
  };
}
