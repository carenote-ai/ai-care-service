// 이 기기에 등록한 푸시 토큰의 ID(`pushTokenId`). 알림 설정 보고와 로그아웃 때 씁니다. FCM 토큰 값은 담지 않습니다.
export interface PushTokenStore {
  get(): string | null;
  set(pushTokenId: string): void;
  clear(): void;
}

export function createMemoryPushTokenStore(): PushTokenStore {
  let value: string | null = null;
  return { get: () => value, set: (id) => (value = id), clear: () => (value = null) };
}

const KEY = "care-app:pushTokenId";

export function createStoragePushTokenStore(storage: Storage = window.localStorage): PushTokenStore {
  return { get: () => storage.getItem(KEY), set: (id) => storage.setItem(KEY, id), clear: () => storage.removeItem(KEY) };
}
