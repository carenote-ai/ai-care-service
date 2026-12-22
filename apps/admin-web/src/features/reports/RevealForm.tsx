import { SENSITIVE_VIEW_REASON_MAX } from "@ai-care/contracts";
import { Alert, Button, TextArea } from "@ai-care/ui";
import { useState } from "react";
import { isForbidden } from "../../api/index.js";

export interface RevealFormProps {
  /** 사유를 실어 펼치기를 부릅니다. 실패하면 던집니다. */
  onReveal: (reason: string) => Promise<void>;
}

/**
 * 민감 항목 펼치기의 사유 입력(`AD-063`, 부록 B 112번). 사유가 비었거나 공백뿐이면 펼칠 수 없습니다(서버도 400으로 막음).
 * 사유는 서버가 감사 로그에 남깁니다. 화면은 사유를 따로 저장하지 않습니다.
 */
export function RevealForm({ onReveal }: RevealFormProps) {
  const [reason, setReason] = useState("");
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const trimmed = reason.trim();

  async function submit() {
    if (!trimmed || sending) return;
    setSending(true);
    setFailure(null);
    try {
      await onReveal(trimmed);
    } catch (error) {
      setFailure(isForbidden(error) ? "펼칠 권한이 없습니다. 관리자 권한이 바뀌었을 수 있습니다." : "펼치지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
      setSending(false);
    }
  }

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <TextArea label="펼치는 사유" value={reason} onChange={setReason} maxLength={SENSITIVE_VIEW_REASON_MAX} hint="사유는 열람 기록과 함께 감사 로그에 남습니다." rows={3} />
      {failure ? <Alert tone="danger">{failure}</Alert> : null}
      <div className="cn-admin-actions">
        <Button type="submit" variant="secondary" size="medium" className="cn-act-gray" disabled={!trimmed || sending}>
          {sending ? "펼치는 중" : "펼치기"}
        </Button>
      </div>
    </form>
  );
}
