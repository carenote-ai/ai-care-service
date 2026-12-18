import type { SecureStorage } from "../offline/secureStorage.js";
import type { RefreshTokenStore } from "./refreshTokenStore.js";

const KEY = "refreshToken";

/**
 * 기기 암호화 저장소에 갱신 토큰을 둡니다(명세 F-OPS-07 "토큰 보관"). `RefreshTokenStore`는 동기 인터페이스라
 * 시작할 때 한 번 읽어 메모리에 올려 두고(`loadSecureRefreshTokenStore`), 바꿀 때는 메모리를 먼저 바꾼 뒤 저장소에 씁니다.
 * 저장소에 쓰지 못해도 이번 실행은 계속되고 다음 실행 때 다시 로그인합니다.
 * `key`를 바꾸면 같은 방식으로 다른 토큰(대상자 폰 토큰, #169)을 둡니다. 기본은 갱신 토큰의 키입니다.
 */
export async function loadSecureRefreshTokenStore(storage: SecureStorage, key: string = KEY): Promise<RefreshTokenStore> {
  let token: string | null = await storage.get(key).catch(() => null);
  // 쓰기 순서를 지키려고 한 줄로 잇습니다(`set` 직후 `clear`가 먼저 끝나 토큰이 되살아나는 것을 막습니다).
  let queue: Promise<unknown> = Promise.resolve();
  // 쓰기·지우기가 실패하면 한 번 더 시도합니다(지우기가 조용히 실패하면 로그아웃 뒤 토큰이 되살아납니다).
  const enqueue = (job: () => Promise<void>) => {
    queue = queue.then(() => job().catch(job)).catch(() => undefined);
  };
  return {
    get: () => token,
    set(next) {
      token = next;
      enqueue(() => storage.set(key, next));
    },
    clear() {
      token = null;
      enqueue(() => storage.remove(key));
    },
  };
}
