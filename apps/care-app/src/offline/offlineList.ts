import type { RecipientOfflineCacheItem } from "@ai-care/contracts";
import type { SecureStorage } from "./secureStorage.js";

// 담당자 폰의 "서버 없이 보는 목록"(명세 F-OPS-07, 부록 B 23번 `보안 확인 전`).
// 1·2차로 배정된 대상자의 번호·이름·전화번호만 암호화 저장소에 둡니다. 주소와 건강정보는 받지도 않습니다.
// 로그인·앱 실행·배정 변경 알림 때 갱신하고, 로그아웃·배정 해제(빈 목록)·`retention.offline_cache_day`일 동안 갱신하지 못했을 때 지웁니다.

const KEY = "offlineRecipients";
const DAY_MS = 24 * 60 * 60 * 1000;

interface Stored {
  /** 마지막으로 서버에서 받아 저장한 시각(ms). 지우는 기한의 기준입니다. */
  savedAt: number;
  items: RecipientOfflineCacheItem[];
}

/** 저장소에서 읽은 값이 우리가 쓴 모양인지 봅니다. 모양이 다르면 `null`입니다. */
function parseStored(raw: string): Stored | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { savedAt, items } = value as { savedAt?: unknown; items?: unknown };
  if (typeof savedAt !== "number" || !Number.isFinite(savedAt) || !Array.isArray(items)) return null;
  const parsed: RecipientOfflineCacheItem[] = [];
  for (const item of items) {
    if (typeof item !== "object" || item === null) return null;
    const { id, recipientCode, name, phone } = item as Record<string, unknown>;
    if (typeof id !== "string" || typeof recipientCode !== "string" || typeof name !== "string") return null;
    if (phone !== null && typeof phone !== "string") return null;
    parsed.push({ id, recipientCode, name, phone });
  }
  return { savedAt, items: parsed };
}

export interface OfflineListStore {
  /** 서버에서 받은 목록으로 통째로 바꿉니다. 빈 목록(배정 해제)이면 저장하지 않고 지웁니다. */
  replace(items: readonly RecipientOfflineCacheItem[]): Promise<void>;
  /** 저장한 목록. 없거나 기한이 지났거나 읽을 수 없으면 `null`입니다(기한이 지난 것은 이때 지웁니다). */
  load(): Promise<RecipientOfflineCacheItem[] | null>;
  /** 긴급 푸시의 `recipientId`로 한 명을 찾습니다. */
  find(recipientId: string): Promise<RecipientOfflineCacheItem | null>;
  clear(): Promise<void>;
  /** 기한이 지났으면 지웁니다. 앱을 켤 때 부릅니다. */
  purgeIfExpired(): Promise<void>;
}

export interface OfflineListStoreOptions {
  storage: SecureStorage;
  /** `retention.offline_cache_day`. 코드에 숫자를 두지 않고 빌드 때 설정 파일에서 받습니다. */
  retentionDay: number;
  /** 시험이 시각을 정합니다. 기본은 기기 시각입니다. */
  now?: () => number;
}

export function createOfflineListStore({ storage, retentionDay, now = Date.now }: OfflineListStoreOptions): OfflineListStore {
  const retentionMs = retentionDay * DAY_MS;

  async function read(): Promise<Stored | null> {
    let raw: string | null;
    try {
      raw = await storage.get(KEY);
    } catch {
      return null;
    }
    if (raw === null) return null;
    const parsed = parseStored(raw);
    if (!parsed) {
      // 못 읽는 값은 보여 줄 수 없으므로 지웁니다.
      await storage.remove(KEY).catch(() => undefined);
      return null;
    }
    const age = now() - parsed.savedAt;
    // 기한이 지났거나, 기기 시각이 저장 시각보다 크게 앞서 있어(음수) 나이를 믿을 수 없으면 지웁니다.
    if (age >= retentionMs || age < -DAY_MS) {
      await storage.remove(KEY).catch(() => undefined);
      return null;
    }
    return parsed;
  }

  // 지우기가 실패하면 로그아웃한 뒤에도 목록이 남으므로 한 번 더 시도합니다.
  const clear = async () => {
    try {
      await storage.remove(KEY);
    } catch {
      await storage.remove(KEY);
    }
  };

  return {
    async replace(items) {
      if (items.length === 0) return clear();
      const body: Stored = {
        savedAt: now(),
        // 허용 목록 밖의 값이 섞여 와도 저장하지 않게 네 칸만 골라 담습니다.
        items: items.map(({ id, recipientCode, name, phone }) => ({ id, recipientCode, name, phone })),
      };
      await storage.set(KEY, JSON.stringify(body));
    },
    async load() {
      return (await read())?.items ?? null;
    },
    async find(recipientId) {
      return (await read())?.items.find((item) => item.id === recipientId) ?? null;
    },
    clear,
    async purgeIfExpired() {
      await read();
    },
  };
}
