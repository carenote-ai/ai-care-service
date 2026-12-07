import type { DispatchRequest, DispatchResult, NotificationDispatcher } from "./dispatcher.js";

// 시험용 가짜 발송기. 받은 요청을 모으고, 실패하게 만들 수 있습니다. 실제 FCM·Redis를 부르지 않습니다.

export interface FakeDispatcherOptions {
  /** `true`를 돌려주면 그 호출을 실패시킵니다. `attempt`는 이 발송기의 전체 호출 순번(1부터)입니다. 기본은 모두 성공. */
  shouldFail?: (request: DispatchRequest, attempt: number) => boolean;
  /** 돌려줄 수락 시각. 기본은 지금. */
  now?: () => Date;
  /** 호출을 이만큼(ms) 늦춥니다. 제한시간 시험용. */
  delayMs?: number;
}

export interface FakeDispatcher extends NotificationDispatcher {
  /** 호출된 요청 전부(실패한 것 포함) */
  readonly requests: DispatchRequest[];
  /** 수락된 요청만 */
  readonly accepted: DispatchRequest[];
}

export function createFakeDispatcher(options: FakeDispatcherOptions = {}): FakeDispatcher {
  const requests: DispatchRequest[] = [];
  const accepted: DispatchRequest[] = [];
  return {
    requests,
    accepted,
    async dispatch(request): Promise<DispatchResult> {
      requests.push(request);
      if (options.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
      if (options.shouldFail?.(request, requests.length)) {
        return { ok: false, error: "FAKE_DISPATCH_FAILURE" };
      }
      accepted.push(request);
      return { ok: true, acceptedAt: (options.now ?? (() => new Date()))() };
    },
  };
}
