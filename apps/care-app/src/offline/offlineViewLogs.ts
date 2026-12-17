import type { OfflineViewLogRequest } from "@ai-care/contracts";
import { ApiError } from "../api/client.js";
import type { SecureStorage } from "./secureStorage.js";

// 서버 없이 본 기록(명세 02 F-OPS-05·07). API 서버에 닿지 않는 동안 `CM-090`에서 이름·전화번호를 본 사실을 폰에 남겼다가,
// 연결되면 `POST /offline-view-logs`로 올립니다. 기록에는 ID와 본 시각만 있고 이름·전화번호는 없습니다.
// 같은 `eventId`는 서버가 한 줄만 남기므로, 올리다 응답을 잃어도 다시 올려도 됩니다.

const KEY = "offlineViewLogs";

export interface OfflineViewLogQueue {
  /** 본 기록 하나를 폰에 남깁니다. */
  add(entry: Pick<OfflineViewLogRequest, "incidentId" | "recipientId">): Promise<void>;
  /** 남은 기록을 올립니다. 서버가 받았거나 다시 보내도 소용없다고 답한 기록은 지우고, 연결 문제는 남깁니다. */
  flush(send: (body: OfflineViewLogRequest) => Promise<unknown>): Promise<void>;
  /** 지금 남은 기록 수(시험·표시용). */
  count(): Promise<number>;
}

export interface OfflineViewLogQueueOptions {
  storage: SecureStorage;
  /** 시험이 값을 정합니다. 기본은 기기 시각과 난수 UUID입니다. */
  now?: () => Date;
  newId?: () => string;
}

function parse(raw: string | null): OfflineViewLogRequest[] {
  if (raw === null) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const entries: OfflineViewLogRequest[] = [];
  for (const item of value) {
    const { eventId, incidentId, recipientId, viewedAt } = (item ?? {}) as Record<string, unknown>;
    if (typeof eventId === "string" && typeof incidentId === "string" && typeof recipientId === "string" && typeof viewedAt === "string") {
      entries.push({ eventId, incidentId, recipientId, viewedAt });
    }
  }
  return entries;
}

/** 역할·배정 때문에 거절한 403. 이 두 코드만 다시 보내도 소용없는 거절입니다. */
const PERMANENT_FORBIDDEN_CODES: readonly string[] = ["AUTH_ROLE_FORBIDDEN", "RECIPIENT_NOT_ASSIGNED"];

/**
 * 올려도 서버가 받아 주지 않는 답(잘못된 기록, 배정이 풀림, 없는 사건)이면 그 기록은 버립니다. 안 그러면 영영 남습니다.
 * 403은 코드를 봅니다. `CLIENT_VERSION_UNSUPPORTED`(앱이 낡음)는 업데이트하면 올라가므로 남깁니다.
 */
function isPermanentRejection(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 403) return PERMANENT_FORBIDDEN_CODES.includes(error.code);
  return [400, 404, 422].includes(error.status);
}

export function createOfflineViewLogQueue({ storage, now = () => new Date(), newId = () => crypto.randomUUID() }: OfflineViewLogQueueOptions): OfflineViewLogQueue {
  // 읽고 고쳐 쓰는 동작이 겹치면 기록이 사라지므로 한 줄로 이어서 합니다.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(job: () => Promise<T>): Promise<T> => {
    const run = chain.then(job, job);
    chain = run.catch(() => undefined);
    return run;
  };
  const read = async () => parse(await storage.get(KEY));
  const write = async (entries: OfflineViewLogRequest[]) => {
    if (entries.length === 0) await storage.remove(KEY);
    else await storage.set(KEY, JSON.stringify(entries));
  };

  return {
    add: (entry) =>
      serial(async () => {
        const entries = await read();
        entries.push({ eventId: newId(), incidentId: entry.incidentId, recipientId: entry.recipientId, viewedAt: now().toISOString() });
        await write(entries);
      }),
    flush: (send) =>
      serial(async () => {
        const entries = await read();
        const kept: OfflineViewLogRequest[] = [];
        let stopped = false;
        for (const entry of entries) {
          if (stopped) {
            kept.push(entry);
            continue;
          }
          try {
            await send(entry);
          } catch (error) {
            if (isPermanentRejection(error)) continue;
            // 연결 문제나 서버 오류면 이 기록과 나머지를 다음에 다시 올립니다.
            kept.push(entry);
            stopped = true;
          }
        }
        if (kept.length !== entries.length) await write(kept);
      }),
    count: async () => (await read()).length,
  };
}
