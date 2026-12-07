import type { Logger } from "../logger.js";

// 로컬·테스트용 가짜 푸시. 실제 FCM 대신 콘솔 로그만 남기고, 결과를 테스트에서 고릅니다. (F-OPS-06)
export interface PushMessage {
  /** 기기 토큰. 로그에는 남기지 않습니다. */
  token: string;
  data: Record<string, string>;
}

export type PushResult = { ok: true; messageId: string } | { ok: false; error: string };

export interface PushSender {
  send(message: PushMessage): Promise<PushResult>;
}

export type FakePushMode =
  | { kind: "always-success" }
  | { kind: "always-fail" }
  /** 1~(n-1)번째 호출은 실패하고 n번째부터 성공합니다. */
  | { kind: "succeed-on-nth"; n: number };

export const fakePush = {
  alwaysSuccess: (): FakePushMode => ({ kind: "always-success" }),
  alwaysFail: (): FakePushMode => ({ kind: "always-fail" }),
  succeedOnNth: (n: number): FakePushMode => ({ kind: "succeed-on-nth", n }),
};

export class FakePushSender implements PushSender {
  private mode: FakePushMode;
  private attempts = 0;
  readonly sent: PushMessage[] = [];

  constructor(
    private readonly logger: Logger,
    mode: FakePushMode = fakePush.alwaysSuccess(),
  ) {
    this.mode = mode;
  }

  /** 결과를 바꾸고 호출 횟수를 0으로 되돌립니다. */
  setMode(mode: FakePushMode): void {
    this.mode = mode;
    this.attempts = 0;
    this.sent.length = 0;
  }

  get attemptCount(): number {
    return this.attempts;
  }

  send(message: PushMessage): Promise<PushResult> {
    this.attempts += 1;
    const attempt = this.attempts;
    const succeeded = this.decide(attempt);
    this.logger.info("가짜 푸시 발송", {
      attempt,
      succeeded,
      mode: this.mode.kind,
      messageType: message.data.type,
    });
    if (!succeeded) {
      return Promise.resolve({ ok: false, error: "FAKE_PUSH_FAILURE" });
    }
    this.sent.push(message);
    return Promise.resolve({ ok: true, messageId: `fake-${attempt}` });
  }

  private decide(attempt: number): boolean {
    switch (this.mode.kind) {
      case "always-success":
        return true;
      case "always-fail":
        return false;
      case "succeed-on-nth":
        return attempt >= this.mode.n;
    }
  }
}
