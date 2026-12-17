import type { DispatchCheckReply } from "@ai-care/contracts";
import { Alert, Button } from "@ai-care/ui";

export interface DispatchCheckPromptProps {
  busy: boolean;
  onReply: (reply: DispatchCheckReply) => void;
}

/**
 * `ST-020`의 도착 확인(명세 05장 ST-020 상태 "도착 확인", 03 F-INC-11, 이슈 #136).
 * "현장 출동" 뒤 "도착하셨나요?" 알림(`DISPATCH_CHECK`)을 눌러 들어온 조치한 본인에게 세 버튼을 보여 줍니다.
 * "도착함"이면 결과 입력(결과 분류)으로 옮겨 갑니다. 답을 기다리는 시간과 다시 묻는 횟수는 서버가 정합니다.
 */
export function DispatchCheckPrompt({ busy, onReply }: DispatchCheckPromptProps) {
  return (
    <Alert tone="warning" title="도착하셨나요?">
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" size="medium" disabled={busy} onClick={() => onReply("ARRIVED")}>
          도착함
        </Button>
        <Button variant="secondary" size="medium" disabled={busy} onClick={() => onReply("ON_THE_WAY")}>
          가는 중
        </Button>
        <Button variant="danger" size="medium" disabled={busy} onClick={() => onReply("CANNOT_GO")}>
          못 감
        </Button>
      </div>
    </Alert>
  );
}
