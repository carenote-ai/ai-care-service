// 시험용 가짜 "브라우저 하나": 탭들이 같이 쓰는 Web Locks(차례대로 하나씩)와 BroadcastChannel(보낸 탭 말고 모두에게, 비동기로 전달).
// `deliveryDelayMs`로 알림 전달을 늦춰 "잠금은 먼저 넘어왔는데 끝났다는 알림은 아직 안 온" 경우를 만듭니다.
import { CrossTabRefresh, type TabChannel, type TabLocks } from "../session/crossTabRefresh.js";

export interface FakeBrowser {
  /** 새 탭의 갱신 조정 객체 */
  tab(options?: { waitMs?: number; settleMs?: number }): CrossTabRefresh;
  /** 잠금을 받은 횟수 */
  readonly lockGrants: number;
}

export function createFakeBrowser(options: { deliveryDelayMs?: number } = {}): FakeBrowser {
  let tail: Promise<unknown> = Promise.resolve();
  let held = false;
  let lockGrants = 0;
  const locks: TabLocks = {
    request<T>(_name: string, lockOptions: { ifAvailable?: boolean }, callback: (lock: unknown) => Promise<T>): Promise<T> {
      if (lockOptions.ifAvailable && held) return callback(null);
      const run = tail.then(async () => {
        held = true;
        lockGrants += 1;
        try {
          return await callback({});
        } finally {
          held = false;
        }
      });
      tail = run.catch(() => undefined);
      if (lockOptions.ifAvailable) held = true; // 비어 있어 바로 받은 경우: 같은 차례의 다른 요청은 기다리게 함
      return run;
    },
  };
  const listeners: Array<{ owner: object; listener: (event: { data: unknown }) => void }> = [];
  return {
    get lockGrants() {
      return lockGrants;
    },
    tab(tabOptions = {}) {
      const owner = {};
      const channel: TabChannel = {
        postMessage(message) {
          const data = structuredClone(message);
          for (const entry of listeners) {
            if (entry.owner !== owner) setTimeout(() => entry.listener({ data }), options.deliveryDelayMs ?? 0);
          }
        },
        addEventListener(_type, listener) {
          listeners.push({ owner, listener });
        },
      };
      return new CrossTabRefresh({ locks, channel, waitMs: tabOptions.waitMs, settleMs: tabOptions.settleMs ?? 5 });
    },
  };
}
