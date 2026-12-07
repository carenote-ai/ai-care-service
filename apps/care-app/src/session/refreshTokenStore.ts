/**
 * 갱신 토큰 보관(본문 방식 `BODY`일 때만 씀).
 * 기기 암호화 저장소는 #123·#124의 네이티브 기능이라 그 전에는 개발용 저장소(localStorage)로 둡니다.
 * 접근 토큰은 여기에 두지 않고 메모리에만 둡니다(이슈 #83 하지 말 것).
 * PC 브라우저의 쿠키 방식에서는 앱이 갱신 토큰을 읽을 수 없어 이 저장소를 쓰지 않습니다.
 */
export interface RefreshTokenStore {
  get(): string | null;
  set(token: string): void;
  clear(): void;
}

const KEY = "cn.dev.refreshToken";

/** 개발용. #124가 기기 암호화 저장소 구현으로 바꿉니다. */
export function createDevRefreshTokenStore(storage: Storage = window.localStorage): RefreshTokenStore {
  return {
    get() {
      try {
        return storage.getItem(KEY);
      } catch {
        return null;
      }
    },
    set(token) {
      try {
        storage.setItem(KEY, token);
      } catch {
        /* 저장하지 못하면 다음 실행 때 다시 로그인합니다. */
      }
    },
    clear() {
      try {
        storage.removeItem(KEY);
      } catch {
        /* 지울 것이 없습니다. */
      }
    },
  };
}
