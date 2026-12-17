// 기기 암호화 저장소(명세 F-OPS-07 "토큰 보관"·"서버 없이 보는 목록"). 값은 네이티브 플러그인 `CareSecureStorage`
// (`android/…/CareSecureStoragePlugin.java`, Android Keystore 키로 암호화한 SharedPreferences)가 보관합니다.

export interface SecureStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

interface CareSecureStoragePlugin {
  get(options: { key: string }): Promise<{ value: string | null }>;
  set(options: { key: string; value: string }): Promise<void>;
  remove(options: { key: string }): Promise<void>;
}

/**
 * 실제 플러그인을 늦게 불러옵니다. Capacitor 플러그인 Proxy를 그대로 Promise로 돌려주면 `await`가 `then`을 불러 실패하므로
 * 쓰는 메서드만 담은 보통 객체로 감쌉니다(`devicePermissions.ts`와 같은 방식).
 */
export function createNativeSecureStorage(): SecureStorage {
  let loaded: Promise<{ plugin: CareSecureStoragePlugin }> | null = null;
  const load = () =>
    (loaded ??= import("@capacitor/core").then(({ registerPlugin }) => ({ plugin: registerPlugin<CareSecureStoragePlugin>("CareSecureStorage") })));
  return {
    get: async (key) => (await (await load()).plugin.get({ key })).value ?? null,
    set: async (key, value) => (await load()).plugin.set({ key, value }),
    remove: async (key) => (await load()).plugin.remove({ key }),
  };
}

/** 시험과 개발용. 기기에 남지 않습니다. */
export function createMemorySecureStorage(initial: Record<string, string> = {}): SecureStorage {
  const map = new Map(Object.entries(initial));
  return {
    get: async (key) => map.get(key) ?? null,
    set: async (key, value) => void map.set(key, value),
    remove: async (key) => void map.delete(key),
  };
}
