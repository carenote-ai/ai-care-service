import { Alert, Button, Card, ChoiceChips, ListState } from "@ai-care/ui";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { ApiError } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { useDocument, useUploadDocument } from "../../features/documents/queries.js";
import { useRecipientDashboard } from "../../features/home/queries.js";
import { ROUTES } from "../../routes.js";

/** 400 응답의 사유. 서버 문구(개인정보 없음)를 그대로 보입니다. */
function uploadErrorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  return "올리지 못했습니다. 네트워크를 확인하고 다시 시도해 주세요.";
}

/** CW-030 PDF 올리기. 대상자를 고르고 PDF를 올린 뒤, "다시 확인"으로 추출 상태를 받아 결과 보기로 넘어갑니다(명세 05장 CW-030). */
export function PdfUpload() {
  const navigate = useNavigate();
  const dashboard = useRecipientDashboard();
  const upload = useUploadDocument();
  const [recipientId, setRecipientId] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const documentId = upload.data?.documentId;
  const document = useDocument(documentId, { fetchOnMount: false });
  const status = document.data?.status ?? upload.data?.status;
  const recipients = dashboard.data ?? [];

  const canUpload = recipientId !== null && file !== null && !upload.isPending;
  const submit = () => {
    if (recipientId === null || file === null) return;
    upload.mutate({ recipientId, file });
  };

  return (
    <AppShell title="PDF 올리기" onBack={() => navigate(ROUTES.careWorkerHome)}>
      {documentId === undefined ? (
        <Card title="올릴 파일">
          {dashboard.isPending ? (
            <ListState state="loading" />
          ) : dashboard.isError ? (
            <ListState state="error" onRetry={() => void dashboard.refetch()} />
          ) : recipients.length === 0 ? (
            <ListState state="empty" emptyMessage="배정된 대상자가 없습니다. 관리자에게 문의하세요." />
          ) : (
            <div className="flex flex-col gap-4">
              <ChoiceChips
                label="대상자"
                options={recipients.map((r) => ({ value: r.id, label: r.name }))}
                value={recipientId}
                onChange={setRecipientId}
              />
              <div className="form-group">
                <div className="form-tit">
                  <label htmlFor="cw030-file">PDF 파일</label>
                </div>
                <input
                  id="cw030-file"
                  type="file"
                  accept="application/pdf"
                  aria-describedby="cw030-file-hint"
                  onChange={(event) => {
                    setFile(event.target.files?.[0] ?? null);
                    upload.reset();
                  }}
                />
                <p id="cw030-file-hint" className="form-hint">
                  전산에서 내보낸 글자 PDF만 올릴 수 있습니다. 5MB, 10쪽 이하, 암호가 없어야 합니다. 스캔본은 지원하지 않습니다.
                </p>
              </div>
              {upload.isError ? (
                <Alert tone="danger" title="올리지 못했습니다">
                  {uploadErrorMessage(upload.error)}
                </Alert>
              ) : null}
              <Button block disabled={!canUpload} onClick={submit}>
                {upload.isPending ? "올리는 중입니다" : "올리기"}
              </Button>
            </div>
          )}
        </Card>
      ) : (
        <Card title="읽은 결과">
          {status === "EXTRACTED" && document.data?.visitLogId ? (
            <div className="flex flex-col gap-4">
              <Alert tone="success">내용을 읽었습니다. 결과를 확인해 주세요.</Alert>
              <Button block onClick={() => navigate(ROUTES.extraction(documentId))}>
                결과 보기
              </Button>
            </div>
          ) : status === "FAILED" ? (
            <div className="flex flex-col gap-4">
              <Alert tone="danger" title="자동 추출에 실패했습니다. 직접 입력해 주세요">
                {document.data?.failReason ?? null}
              </Alert>
              {document.data?.extractedText ? (
                <details open>
                  <summary>원문 텍스트</summary>
                  <pre className="whitespace-pre-wrap text-meta">{document.data.extractedText}</pre>
                </details>
              ) : null}
              <Button block onClick={() => navigate(`${ROUTES.newVisitLog}${recipientId ? `?recipientId=${recipientId}` : ""}`)}>
                직접 입력
              </Button>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <Alert tone="info">내용을 읽는 중입니다. 잠시 뒤 "다시 확인"을 눌러 주세요.</Alert>
              {document.isError ? <Alert tone="warning">상태를 받지 못했습니다. 다시 확인해 주세요.</Alert> : null}
              <Button block variant="secondary" disabled={document.isFetching} onClick={() => void document.refetch()}>
                다시 확인
              </Button>
            </div>
          )}
        </Card>
      )}
    </AppShell>
  );
}
