import type { Logger } from "../logger.js";
import type { FakePushMode } from "../push/fake-push.js";
import { fakePush } from "../push/fake-push.js";

// 운영 알림을 실제로 내보내는 곳. Discord(운영)와 가짜 구현(콘솔 로그, 로컬·시험)을 바꿔 끼웁니다. (F-OPS-06)

export type OpsAlertTransportResult =
  | { ok: true }
  | {
      ok: false;
      /** 다시 보내면 될 수 있는 실패인지. 주소 오류·권한 없음처럼 소용없는 실패는 `false` */
      retryable: boolean;
      /** `HTTP_500`, `TIMEOUT`, `NETWORK` 같은 코드. 오류 문구나 주소는 담지 않습니다. */
      reason: string;
    };

export interface OpsAlertTransport {
  send(content: string): Promise<OpsAlertTransportResult>;
}

/** 로컬·시험용. Discord로 보내지 않고 콘솔 로그만 남기며, 성공·실패를 시험에서 고릅니다. */
export class FakeOpsAlertTransport implements OpsAlertTransport {
  private mode: FakePushMode;
  private attempts = 0;
  /** 성공으로 "보낸" 알림 내용 */
  readonly sent: string[] = [];

  constructor(
    private readonly logger: Logger,
    mode: FakePushMode = fakePush.alwaysSuccess(),
  ) {
    this.mode = mode;
  }

  setMode(mode: FakePushMode): void {
    this.mode = mode;
    this.attempts = 0;
    this.sent.length = 0;
  }

  get attemptCount(): number {
    return this.attempts;
  }

  send(content: string): Promise<OpsAlertTransportResult> {
    this.attempts += 1;
    const succeeded = this.decide(this.attempts);
    // 알림 내용에는 개인정보가 없습니다(대상 번호, 메시지 종류, 단계, 사유뿐).
    this.logger.info("가짜 운영 알림", { attempt: this.attempts, succeeded, mode: this.mode.kind, content });
    if (!succeeded) {
      return Promise.resolve({ ok: false, retryable: true, reason: "FAKE_FAILURE" });
    }
    this.sent.push(content);
    return Promise.resolve({ ok: true });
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
