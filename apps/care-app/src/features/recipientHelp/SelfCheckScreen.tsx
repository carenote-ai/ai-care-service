import { Alert, Button } from "@ai-care/ui";
import type { SelfCheckReply } from "@ai-care/contracts";

/**
 * RC-020 넘어지셨나요?(명세 05장, 03 F-INC-12). 낙상 사건의 본인 확인 알림(`SELF_CHECK`)이 오면 화면 전체를 덮습니다.
 * "괜찮아요"(`OK`)는 사건을 오탐으로 끝내고, "도와주세요"(`HELP`)는 사건을 바로 119로 넘깁니다. 누른 뒤에는 "담당자에게 알렸습니다"를 보여 줍니다.
 * 답이 없어도 체인은 그대로 갑니다. 사건이 끝나면 부르는 쪽이 화면을 닫습니다.
 */
export function SelfCheckScreen({ answered, replyFailed, onReply }: { answered: boolean; replyFailed: boolean; onReply(reply: SelfCheckReply): void }) {
  return (
    <div role="alertdialog" aria-modal="true" aria-label="넘어지셨나요?" className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-8 bg-page p-6 text-center text-fg">
      <h1 className="text-huge font-bold text-fg-strong">넘어지셨나요?</h1>
      {answered ? (
        <p className="text-big font-bold text-fg-strong" role="status">
          담당자에게 알렸습니다
        </p>
      ) : (
        <div className="flex w-full max-w-md flex-col gap-4">
          {replyFailed ? <Alert tone="danger">보내지 못했습니다. 다시 눌러 주세요.</Alert> : null}
          <Button size="xlarge" block variant="secondary" onClick={() => onReply("OK")}>
            괜찮아요
          </Button>
          <Button size="xlarge" block variant="danger" onClick={() => onReply("HELP")}>
            도와주세요
          </Button>
        </div>
      )}
    </div>
  );
}
