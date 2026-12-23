import { ActionBar, AppFrame, Button, ConfirmDialog, Alert, ForbiddenNotice, ListState } from "@ai-care/ui";
import { useRef, useState } from "react";
import { useParams, useNavigate } from "react-router-dom";
import type { DocumentDetailResponse } from "@ai-care/contracts";
import { isInaccessible } from "../../api/index.js";
import { useConfirmVisitLog, useDocument } from "../../features/documents/queries.js";
import { buildExtractionView } from "../../features/documents/view.js";
import { useRecipientDashboard } from "../../features/home/queries.js";
import { useCancelVisitLog, useVisitLog, useVisitLogSchema } from "../../features/visitLog/queries.js";
import { VisitLogForm, type ReviewMode } from "../../features/visitLog/VisitLogForm.js";
import { ROUTES } from "../../routes.js";

/** 원문 텍스트(모바일·PC 모두 접는 영역. PC 나란히 배치는 `P1`) */
function RawText({ text, open = false }: { text: string | null; open?: boolean }) {
  return (
    <details className="cn-formcard cn-raw" open={open}>
      <summary>{open ? "원문 텍스트" : "원문 텍스트 보기"}</summary>
      <pre>{text ?? "읽은 글자가 없습니다."}</pre>
    </details>
  );
}

/** 추출 실패: 원문 텍스트와 빈 폼(명세 04 F-VLOG-03 "추출에 실패하면"). */
function FailedExtraction({ detail }: { detail: DocumentDetailResponse }) {
  const schema = useVisitLogSchema();
  const recipients = useRecipientDashboard();
  return (
    <>
      <section className="cn-formcard cn-msg" aria-label="추출 상태">
        <p className="cn-msg-title bad">자동 추출에 실패했습니다. 직접 입력해 주세요</p>
        {detail.failReason ? <p className="cn-msg-sub">{detail.failReason}</p> : null}
      </section>
      <RawText text={detail.extractedText} open />
      {schema.data && recipients.data ? (
        <VisitLogForm schema={schema.data} recipients={recipients.data} initialRecipientId={null} editing={null} />
      ) : schema.isError || recipients.isError ? (
        <ListState
          state="error"
          onRetry={() => {
            void schema.refetch();
            void recipients.refetch();
          }}
        />
      ) : (
        <ListState state="loading" />
      )}
    </>
  );
}

/** 추출된 확인 전 기록을 `CW-020` 폼에 채워 확인·수정합니다. */
function Review({ detail, visitLogId }: { detail: DocumentDetailResponse; visitLogId: string }) {
  const navigate = useNavigate();
  const log = useVisitLog(visitLogId);
  const schema = useVisitLogSchema();
  const recipients = useRecipientDashboard();
  const confirm = useConfirmVisitLog();
  const discard = useCancelVisitLog(visitLogId);
  const [discarding, setDiscarding] = useState(false);
  /** 이 화면에서 확인 전 상태를 본 적이 있는지. 여기서 확정한 뒤 다시 받은 기록이 확인 전이 아니어도 결과 안내를 지우지 않습니다. */
  const wasDraft = useRef(false);
  if (log.data?.status === "DRAFT") wasDraft.current = true;

  if (log.isError && isInaccessible(log.error)) return <ForbiddenNotice onHome={() => navigate(ROUTES.careWorkerHome)} />;
  if (log.isPending || schema.isPending || recipients.isPending) return <ListState state="loading" />;
  if (!log.data || !schema.data || !recipients.data) {
    return (
      <ListState
        state="error"
        onRetry={() => {
          void log.refetch();
          void schema.refetch();
          void recipients.refetch();
        }}
      />
    );
  }
  if (!wasDraft.current) {
    return (
      <>
        <Alert tone="warning">이미 확인했거나 취소한 기록입니다.</Alert>
        <Button block onClick={() => navigate(ROUTES.visitLog(visitLogId))}>
          기록 보기
        </Button>
      </>
    );
  }

  const view = buildExtractionView(detail);
  const flagged = view ? view.missingCount + view.ambiguousCount : 0;
  const review: ReviewMode = {
    missing: new Set(detail.review?.missing ?? []),
    evidence: new Map((detail.review?.ambiguous ?? []).map((a) => [a.field, a.evidence])),
    confirm: (duplicateResolution) => confirm.mutateAsync({ visitLogId, duplicateResolution }),
    extra: (
      <>
        <button type="button" className="cn-textbtn subtle" disabled={discard.isPending} onClick={() => setDiscarding(true)}>
          추출 결과 버리기
        </button>
        {discard.isError ? (
          <Alert tone="danger" title="버리지 못했습니다">
            {discard.error instanceof Error ? discard.error.message : "다시 시도해 주세요."}
          </Alert>
        ) : null}
      </>
    ),
  };

  return (
    <>
      {view?.isRecipientCodeMismatch ? (
        <div className="cn-banner cn-tone-danger" role="alert">
          <b>문서의 대상자 번호가 선택한 대상자와 다릅니다.</b>
          대상자를 다시 확인해 주세요.
        </div>
      ) : null}
      <div className={flagged > 0 ? "cn-banner cn-tone-warning" : "cn-banner cn-tone-success"}>
        <b>{`누락 ${view?.missingCount ?? 0}개, 확인 필요 ${view?.ambiguousCount ?? 0}개`}</b>
        {flagged > 0 ? "PDF에서 읽은 값입니다. 표시된 항목을 확인해 주세요." : "PDF에서 읽은 값입니다. 확인하고 확인 완료를 눌러 주세요."}
      </div>
      <RawText text={detail.extractedText} />
      <VisitLogForm schema={schema.data} recipients={recipients.data} initialRecipientId={null} editing={log.data} review={review} />
      <ConfirmDialog
        open={discarding}
        sheet
        title="추출 결과를 버릴까요?"
        confirmLabel="버리기"
        cancelLabel="닫기"
        tone="danger"
        busy={discard.isPending}
        onCancel={() => setDiscarding(false)}
        onConfirm={() =>
          discard.mutate(undefined, {
            onSuccess: () => navigate(ROUTES.pdfUpload),
            onSettled: () => setDiscarding(false),
          })
        }
      >
        확인 전 기록을 취소하고 PDF 업로드로 돌아갑니다. 기록은 지우지 않고 취소됨으로 남습니다.
      </ConfirmDialog>
    </>
  );
}

/**
 * CW-031 추출 결과 확인. `CW-020`과 같은 폼에 추출값을 채워 고치고 "확인 완료"로 확정합니다(명세 05장 CW-031, 04 F-VLOG-04).
 * 같은 날짜의 확정 기록이 있으면 `CW-021`이 열립니다(F-VLOG-05). "추출 결과 버리기"는 `[제안]`이고, 확인 전 기록을 지우지 않고 취소합니다.
 */
export function ExtractionReview() {
  const { documentId } = useParams<{ documentId: string }>();
  const navigate = useNavigate();
  const document = useDocument(documentId);
  const back = () => navigate(ROUTES.pdfUpload);

  if (documentId === undefined) {
    return (
      <AppFrame title="추출 결과 확인" onBack={() => navigate(ROUTES.careWorkerHome)}>
        <ListState
          state="empty"
          emptyMessage="확인할 추출 결과를 고르지 않았습니다. PDF를 업로드하면 결과를 볼 수 있습니다."
          emptyAction={
            <Button variant="secondary" onClick={back}>
              PDF 업로드
            </Button>
          }
        />
      </AppFrame>
    );
  }

  const detail = document.data;

  return (
    <AppFrame title="추출 결과 확인" onBack={back}>
      {document.isPending ? (
        <ListState state="loading" />
      ) : document.isError && isInaccessible(document.error) ? (
        <ForbiddenNotice onHome={() => navigate(ROUTES.careWorkerHome)} />
      ) : document.isError || !detail ? (
        <ListState state="error" onRetry={() => void document.refetch()} />
      ) : detail.status === "FAILED" ? (
        <FailedExtraction detail={detail} />
      ) : detail.status !== "EXTRACTED" || detail.visitLogId === null ? (
        <>
          <section className="cn-formcard cn-msg" aria-label="추출 상태">
            <p className="cn-msg-title">내용을 읽는 중입니다</p>
            <div className="cn-runbar" role="progressbar" aria-label="읽는 중" />
            <p className="cn-msg-sub">잠시 뒤 "다시 확인"을 눌러 주세요.</p>
          </section>
          <ActionBar label="추출 결과">
            <Button block variant="secondary" className="cn-act-gray" disabled={document.isFetching} onClick={() => void document.refetch()}>
              다시 확인
            </Button>
          </ActionBar>
        </>
      ) : (
        <Review key={detail.visitLogId} detail={detail} visitLogId={detail.visitLogId} />
      )}
    </AppFrame>
  );
}
