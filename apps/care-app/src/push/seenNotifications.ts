// 표시한 알림 ID를 기기에 기억합니다(명세 03 F-NTF-02 5번, 06장 6). 같은 ID가 다시 오면 알림을 다시 띄우지 않습니다.
// 알림 ID는 서버가 만든 UUID이고 이름·주소를 담지 않습니다. 저장소를 쓸 수 없으면 이 실행 동안만 기억합니다.

const KEY = "cn.seenNotificationIds";
/** 기억하는 개수의 위쪽 한도. 푸시 유효시간이 60초라 오래된 ID는 다시 올 일이 없습니다. */
const DEFAULT_LIMIT = 200;

export interface SeenNotifications {
  /** 처음 보는 ID면 기억하고 true, 이미 본 ID면 false */
  markIfNew(notificationId: string): boolean;
}

export function createSeenNotifications(
  storage: Storage | null = safeLocalStorage(),
  options: { limit?: number } = {},
): SeenNotifications {
  const limit = options.limit ?? DEFAULT_LIMIT;
  let ids: string[] = read(storage);
  return {
    markIfNew(notificationId) {
      if (ids.includes(notificationId)) return false;
      ids = [...ids, notificationId].slice(-limit);
      write(storage, ids);
      return true;
    },
  };
}

function safeLocalStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function read(storage: Storage | null): string[] {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function write(storage: Storage | null, ids: string[]): void {
  try {
    storage?.setItem(KEY, JSON.stringify(ids));
  } catch {
    /* 저장하지 못해도 이 실행 동안은 메모리로 막습니다. */
  }
}
