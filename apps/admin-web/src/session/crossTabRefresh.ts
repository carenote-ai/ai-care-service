// 탭 사이에서 갱신 요청을 한 번에 하나만 보냅니다(명세 F-AUTH-04 3번 "한 번에 하나", 부록 B 330번, 이슈 #640).
// 서버는 갱신할 때마다 갱신 토큰을 바꾸므로, PC 브라우저의 여러 탭이 같은 쿠키로 따로 갱신하면 한쪽이 바뀐 값을 보내게 됩니다.
// - 브라우저 잠금(Web Locks)으로 한 탭만 서버를 부르고, 결과를 탭 사이 알림(BroadcastChannel)으로 나눠 씁니다.
// - 잠금이 비어 있으면 바로 보냅니다. 다른 탭이 잡고 있으면 줄을 서고, 차례가 오면 알림이 닿을 시간(`settleMs`)을 기다린 뒤
//   그 사이 끝난 갱신의 결과가 있으면 그것을 쓰고 서버를 부르지 않습니다. 잠금이 넘어오는 것과 알림이 닿는 것은 순서가 정해져 있지 않아서입니다.
// - 잠금이 없는 환경(오래된 브라우저, 시험의 jsdom)은 탭 안 규칙(SessionManager의 진행 중 갱신 함께 기다리기)만 씁니다.
// care-app의 `src/session/crossTabRefresh.ts`와 같은 내용입니다.
// 나눠 쓰는 값은 접근 토큰과 만료 시각뿐이고 저장소(localStorage·sessionStorage)에는 쓰지 않습니다(이슈 #84). 갱신 토큰은 싣지 않습니다(HttpOnly 쿠키).

/** 갱신 한 번의 결과. `lost`는 갱신 토큰이 폐기·만료돼 로그인이 풀린 것입니다. */
export type SharedRefresh = { kind: "ok"; accessToken: string; accessTokenExpiresAt: string } | { kind: "lost" };

/** `navigator.locks`에서 쓰는 부분. `ifAvailable`이면 다른 탭이 잡고 있을 때 기다리지 않고 `null`로 부릅니다. */
export interface TabLocks {
  request<T>(name: string, options: { ifAvailable?: boolean }, callback: (lock: unknown) => Promise<T>): Promise<T>;
}

type Message = { type: "started"; id: string } | { type: "done"; id: string; result: SharedRefresh | null };

/** `BroadcastChannel`에서 쓰는 부분 */
export interface TabChannel {
  postMessage(message: Message): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

export interface CrossTabRefreshOptions {
  locks: TabLocks | null;
  channel: TabChannel | null;
  /** 다른 탭이 시작했다고 알린 갱신의 결과를 기다리는 가장 긴 시간. 넘으면(그 탭이 닫힘 등) 직접 보냅니다. */
  waitMs?: number;
  /** 줄을 섰다가 잠금을 받은 뒤, 앞 탭의 알림이 닿기를 기다리는 시간 */
  settleMs?: number;
}

const LOCK_NAME = "carenote-token-refresh";
const CHANNEL_NAME = "carenote-token-refresh";

export class CrossTabRefresh {
  /** 받은 알림의 순번. 잠금을 기다리기 시작한 뒤에 끝난 갱신만 나눠 씁니다. */
  private seq = 0;
  private lastDone: { seq: number; result: SharedRefresh } | null = null;
  /** 다른 탭이 시작했고 아직 끝났다는 알림이 없는 갱신 */
  private readonly running = new Set<string>();
  private readonly waiters = new Set<() => void>();
  private readonly waitMs: number;
  private readonly settleMs: number;

  constructor(private readonly options: CrossTabRefreshOptions) {
    this.waitMs = options.waitMs ?? 15_000;
    this.settleMs = options.settleMs ?? 50;
    options.channel?.addEventListener("message", (event) => this.receive(event.data));
  }

  private receive(data: unknown): void {
    const message = data as Message | null;
    if (!message || typeof message !== "object" || typeof message.id !== "string") return;
    this.seq += 1;
    if (message.type === "started") {
      this.running.add(message.id);
    } else if (message.type === "done") {
      this.running.delete(message.id);
      if (message.result) this.lastDone = { seq: this.seq, result: message.result };
    }
    this.waiters.forEach((wake) => wake());
  }

  /** 기다리기 시작한 뒤(`since`)에 다른 탭이 마친 갱신의 결과 */
  private doneSince(since: number): SharedRefresh | null {
    return this.lastDone && this.lastDone.seq > since ? this.lastDone.result : null;
  }

  /** 다른 탭에서 진행 중인 갱신이 끝나기를 기다립니다. 시간 안에 끝나지 않으면 그 갱신을 잊습니다. */
  private waitForRunning(since: number): Promise<SharedRefresh | null> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(this.doneSince(since));
      };
      const check = () => {
        if (this.doneSince(since) || this.running.size === 0) finish();
      };
      const timer = setTimeout(() => {
        this.running.clear();
        finish();
      }, this.waitMs);
      this.waiters.add(check);
      check();
    });
  }

  /** `send`(서버 갱신)를 탭 사이에서 한 번에 하나만 돌립니다. 다른 탭의 결과가 있으면 `send`를 부르지 않고 그것을 돌려줍니다. */
  run(send: () => Promise<SharedRefresh>): Promise<SharedRefresh> {
    const { locks } = this.options;
    if (!locks) return send();
    const since = this.seq;
    return locks.request(LOCK_NAME, { ifAvailable: true }, async (lock) => {
      if (lock) return this.sendAndShare(send);
      // 다른 탭이 갱신 중: 줄을 섭니다.
      return locks.request(LOCK_NAME, {}, async () => {
        await new Promise((resolve) => setTimeout(resolve, this.settleMs));
        const shared = this.doneSince(since) ?? (this.running.size > 0 ? await this.waitForRunning(since) : null);
        return shared ?? this.sendAndShare(send);
      });
    });
  }

  private async sendAndShare(send: () => Promise<SharedRefresh>): Promise<SharedRefresh> {
    const { channel } = this.options;
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    channel?.postMessage({ type: "started", id });
    let result: SharedRefresh | null = null;
    try {
      result = await send();
      return result;
    } finally {
      // 연결 실패 등으로 결과가 없으면 null을 알려 기다리는 탭이 직접 보내게 합니다.
      channel?.postMessage({ type: "done", id, result });
    }
  }
}

/** 브라우저에 Web Locks와 BroadcastChannel이 있으면 둘을 쓰고, 없으면 탭 안 규칙만 씁니다. */
export function createBrowserCrossTabRefresh(): CrossTabRefresh {
  const nav = typeof navigator === "undefined" ? undefined : (navigator as Navigator & { locks?: TabLocks });
  const locks = nav?.locks ?? null;
  const channel = locks && typeof BroadcastChannel !== "undefined" ? (new BroadcastChannel(CHANNEL_NAME) as unknown as TabChannel) : null;
  return new CrossTabRefresh({ locks: locks && channel ? locks : null, channel });
}
