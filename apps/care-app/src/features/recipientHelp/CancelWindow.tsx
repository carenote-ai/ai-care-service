import { Alert, Button } from "@ai-care/ui";

/**
 * RC-011 도움 요청 취소(창, 명세 05장). "도움을 요청했습니다. n초 뒤 119에 신고합니다"와 남은 초, 큰 "취소" 버튼.
 * 남은 초는 서버가 준 값을 이 기기에서 줄여 보여 줍니다. 0이 되면 서버가 폰 상태와 상관없이 신고합니다.
 */
export function CancelWindow({ remainingSec, cancelFailed, onCancel }: { remainingSec: number; cancelFailed: boolean; onCancel(): void }) {
  return (
    <section role="alertdialog" aria-label="도움 요청 취소" className="flex w-full flex-col items-center gap-6 text-center">
      <p className="text-big font-bold text-fg-strong">도움을 요청했습니다.</p>
      <p className="text-big text-fg" role="timer" aria-live="polite">
        {remainingSec}초 뒤 119에 신고합니다
      </p>
      {cancelFailed ? <Alert tone="danger">취소하지 못했습니다. 다시 눌러 주세요.</Alert> : null}
      <Button size="xlarge" block onClick={onCancel}>
        취소
      </Button>
    </section>
  );
}
