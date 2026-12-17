import { Alert, Button, Modal, TextArea } from "@ai-care/ui";
import { REPORT_REJECTION_REASON_MAX } from "@ai-care/contracts";
import { useState } from "react";
import { ApiError } from "../../api/index.js";
import { useRejectReport } from "../../features/reports/queries.js";

/** SW-032 반려(창, 명세 05장): 사유(필수, 500자)를 쓰고 "반려" 또는 "취소". */
export function ReportRejection({ reportId, onClose, onRejected }: { reportId: string; onClose: () => void; onRejected: () => void }) {
  const reject = useRejectReport(reportId);
  const [reason, setReason] = useState("");
  const [failure, setFailure] = useState<string | null>(null);

  const submit = () => {
    setFailure(null);
    reject.mutate(reason.trim(), {
      onSuccess: onRejected,
      onError: (error) => setFailure(error instanceof ApiError ? error.message : "잠시 뒤 다시 시도해 주세요."),
    });
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="보고서 반려"
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button variant="primary" disabled={reason.trim() === "" || reject.isPending} onClick={submit}>
            반려
          </Button>
        </>
      }
    >
      {failure ? (
        <Alert tone="danger" title="반려하지 못했습니다">
          {failure}
        </Alert>
      ) : null}
      <TextArea
        label="반려 사유"
        value={reason}
        onChange={setReason}
        maxLength={REPORT_REJECTION_REASON_MAX}
        hint="사유를 바탕으로 누락 항목을 정리해 담당 생활지원사에게 보냅니다"
        required
      />
    </Modal>
  );
}
