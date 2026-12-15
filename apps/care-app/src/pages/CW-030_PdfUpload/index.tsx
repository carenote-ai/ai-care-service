import { ActionBar, AppFrame, Button, ListState, PickField } from "@ai-care/ui";
import { useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { useDocument, useUploadDocument } from "../../features/documents/queries.js";
import { fileSizeText, uploadProblemOf } from "../../features/documents/view.js";
import { useRecipientDashboard } from "../../features/home/queries.js";
import { ROUTES } from "../../routes.js";

/** 파일 카드 아래 안내·결과 상자 한 개(읽는 중, 다 읽음, 오류가 모두 같은 모양, 부록 B 330번). */
function Message({ title, sub, bad = false, running = false }: { title: string; sub: string; bad?: boolean; running?: boolean }) {
  return (
    <section className="cn-formcard cn-msg" aria-live="polite" aria-label="업로드 상태">
      <p className={bad ? "cn-msg-title bad" : "cn-msg-title"}>{title}</p>
      {running ? <div className="cn-runbar" role="progressbar" aria-label="읽는 중" /> : null}
      <p className="cn-msg-sub">{sub}</p>
    </section>
  );
}

/**
 * CW-030 PDF 업로드. 대상자를 고르고 PDF를 올린 뒤, "다시 확인"으로 추출 상태를 받아 추출 결과 확인(`CW-031`)으로 넘어갑니다(명세 05장 CW-030).
 * 화면을 켜 둔 동안 상태를 저절로 다시 받지 않습니다(#152). 모양은 시안(`cw-030-upload.html`, 부록 B 330번)입니다.
 */
export function PdfUpload() {
  const navigate = useNavigate();
  const dashboard = useRecipientDashboard();
  const upload = useUploadDocument();
  const fileInput = useRef<HTMLInputElement>(null);
  const [recipientId, setRecipientId] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const documentId = upload.data?.documentId;
  const document = useDocument(documentId, { fetchOnMount: false });
  const status = document.data?.status ?? upload.data?.status;
  const recipients = dashboard.data ?? [];
  const picking = documentId === undefined;
  const problem = upload.isError ? uploadProblemOf(upload.error) : null;
  const failed = status === "FAILED";
  const done = status === "EXTRACTED" && Boolean(document.data?.visitLogId);

  const choose = (next: File | null) => {
    setFile(next);
    upload.reset();
  };
  const submit = () => {
    if (recipientId === null || file === null) return;
    upload.mutate({ recipientId, file });
  };
  const manual = () => navigate(`${ROUTES.newVisitLog}${recipientId ? `?recipientId=${recipientId}` : ""}`);
  const again = () => {
    choose(null);
    if (fileInput.current) fileInput.current.value = "";
  };

  let actions: ReactNode;
  if (!picking && done) {
    actions = (
      <Button block onClick={() => navigate(ROUTES.extraction(documentId!))}>
        추출 결과 확인
      </Button>
    );
  } else if (failed || problem?.manual) {
    actions = (
      <>
        <Button variant="secondary" className="cn-act-gray" onClick={again}>
          다른 파일 고르기
        </Button>
        <Button onClick={manual}>직접 입력</Button>
      </>
    );
  } else if (!picking) {
    actions = (
      <Button block variant="secondary" className="cn-act-gray" disabled={document.isFetching} onClick={() => void document.refetch()}>
        다시 확인
      </Button>
    );
  } else {
    actions = (
      <Button
        block
        disabled={recipientId === null || file === null || upload.isPending || (problem !== null && !problem.retry)}
        onClick={submit}
      >
        {upload.isPending ? "업로드하는 중입니다" : problem?.retry ? "다시 시도" : "업로드"}
      </Button>
    );
  }

  return (
    <AppFrame title="PDF 업로드" onBack={() => navigate(ROUTES.careWorkerHome)}>
      {dashboard.isPending ? (
        <ListState state="loading" />
      ) : dashboard.isError ? (
        <ListState state="error" onRetry={() => void dashboard.refetch()} />
      ) : recipients.length === 0 ? (
        <ListState state="empty" emptyMessage="배정된 대상자가 없습니다. 관리자에게 문의하세요." />
      ) : (
        <>
          <section className="cn-formcard" aria-label="대상자와 파일">
            <div className="cn-pickrow">
              대상자
              <PickField
                label="대상자"
                value={recipientId}
                options={recipients.map((r) => ({ value: r.id, label: `${r.name} 님` }))}
                search
                disabled={!picking}
                onChange={setRecipientId}
              />
            </div>
            {file ? (
              <div className={problem && picking ? "cn-filerow bad" : "cn-filerow"}>
                <span className="cn-filerow-icon" aria-hidden>
                  PDF
                </span>
                <span className="cn-filerow-text">
                  <b>{file.name}</b>
                  {fileSizeText(file.size)}
                </span>
                {picking ? (
                  <button type="button" className="cn-textbtn" aria-label={`${file.name} 변경`} onClick={again}>
                    변경
                  </button>
                ) : null}
              </div>
            ) : null}
            {/* 파일 고르기 상자. 고른 뒤에도 입력은 남겨 두어 "변경"으로 다시 고를 수 있게 합니다. */}
            <label className="cn-filebox" hidden={file !== null}>
              <b>PDF 업로드</b>
              PDF만 · 5MB, 10쪽 이하
              <input
                ref={fileInput}
                type="file"
                accept="application/pdf"
                aria-label="PDF 파일"
                aria-describedby="cw030-file-hint"
                onChange={(event) => choose(event.target.files?.[0] ?? null)}
              />
            </label>
            <p id="cw030-file-hint" className="cn-skip">
              전산에서 내보낸 글자 PDF만 올릴 수 있습니다. 암호가 없어야 하고, 스캔본은 지원하지 않습니다.
            </p>
          </section>

          {problem ? (
            <Message bad title={problem.title} sub={problem.fix} />
          ) : failed ? (
            <Message
              bad
              title="자동 추출에 실패했습니다"
              sub={`${document.data?.failReason ? `${document.data.failReason} ` : ""}직접 입력해 주세요. 올린 파일은 남아 있습니다.`}
            />
          ) : done ? (
            <Message title="다 읽었습니다" sub="읽은 값을 확인하고 확인 완료를 눌러 주세요. 확인 전에는 보고서에 들어가지 않습니다." />
          ) : !picking ? (
            <Message
              running
              title="내용을 읽는 중입니다"
              sub={
                document.isError
                  ? "상태를 받지 못했습니다. 다시 확인해 주세요."
                  : '잠시 뒤 "다시 확인"을 눌러 주세요. 이 화면을 떠나도 끝나면 알림으로 알려 드립니다.'
              }
            />
          ) : null}

          {failed && document.data?.extractedText ? (
            <details className="cn-formcard cn-raw" open>
              <summary>원문 텍스트</summary>
              <pre>{document.data.extractedText}</pre>
            </details>
          ) : null}

          <ActionBar label="업로드">{actions}</ActionBar>
        </>
      )}
    </AppFrame>
  );
}
