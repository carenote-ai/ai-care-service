/**
 * 갱신 토큰 보관(본문 방식 `BODY`일 때만 씀).
 * 껍데기(Android)는 기기 암호화 저장소(`secureRefreshTokenStore.ts`)를 쓰고, 이 개발용 저장소(localStorage)는 껍데기가 아닌 곳(개발 서버·mock)에서만 씁니다.
 * 접근 토큰은 여기에 두지 않고 메모리에만 둡니다(이슈 #83 하지 말 것).
 * PC 브라우저의 쿠키 방식에서는 앱이 갱신 토큰을 읽을 수 없어 이 저장소를 쓰지 않습니다.
 */
export interface RefreshTokenStore {
  get(): string | null;
  set(token: string): void;
  clear(): void;
}

const KEY = "cn.dev.refreshToken";

/** 개발용(껍데기가 아닌 곳). `key`를 바꾸면 다른 토큰(대상자 폰 토큰, #169)을 같은 방식으로 둡니다. */
export function createDevRefreshTokenStore(storage: Storage = window.localStorage, key: string = KEY): RefreshTokenStore {
  return {
    get() {
      try {
        return storage.getItem(key);
      } catch {
        return null;
      }
    },
    set(token) {
      try {
        storage.setItem(key, token);
      } catch {
        /* 저장하지 못하면 다음 실행 때 다시 로그인합니다. */
      }
    },
    clear() {
      try {
        storage.removeItem(key);
      } catch {
        /* 지울 것이 없습니다. */
      }
    },
  };
}
