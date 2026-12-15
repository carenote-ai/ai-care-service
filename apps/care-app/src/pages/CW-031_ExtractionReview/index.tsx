import { ActionBar, Alert, AppFrame, Button, ConfirmDialog, ForbiddenNotice, ListState } from "@ai-care/ui";
import { useState } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { useConfirmVisitLog, useDocument } from "../../features/documents/queries.js";
import { buildExtractionView, type ReviewRow } from "../../features/documents/view.js";
import { useCancelVisitLog } from "../../features/visitLog/queries.js";
import { ROUTES } from "../../routes.js";

/** 읽은 값 한 줄: 이름 줄(누락 "원문에 없음"은 빨강, 애매한 값 "확인 필요"는 주황) + 근거 문장 + 값(명세 05장 `CW-031`). */
function Row({ row }: { row: ReviewRow }) {
  const unsure = row.evidence !== null && !row.isMissing;
  return (
    <div className={row.isMissing ? "cn-q miss" : unsure ? "cn-q unsure" : "cn-q"} data-field={row.field}>
      <p className="cn-q-name">
        {row.label}
        {row.isMissing ? <span className="cn-q-flag">원문에 없음</span> : unsure ? <span className="cn-q-flag unsure">확인 필요</span> : null}
      </p>
      {row.evidence !== null ? <p className="cn-q-quote">{`근거: ${row.evidence}`}</p> : null}
      <p className={row.value === null ? "cn-q-value empty" : "cn-q-value"}>{row.value ?? "비어 있음"}</p>
    </div>
  );
}

/**
 * CW-031 추출 결과 확인. 추출값을 항목 이름·값으로 보이고 "확인 완료"로 확정합니다(명세 05장 CW-031).
 * 이 단계는 값을 읽기만 보여 주고(고치기는 후속), 모양은 시안(`cw-020-form.html#review`, 부록 B 330번)입니다.
 * "추출 결과 버리기"는 `[제안]`이고, 확인 전 기록을 지우지 않고 취소한 뒤 PDF 업로드로 돌아갑니다.
 */
export function ExtractionReview() {
  const { documentId } = useParams<{ documentId: string }>();
  const navigate = useNavigate();
  const document = useDocument(documentId);
  const confirm = useConfirmVisitLog();
  const discard = useCancelVisitLog(document.data?.visitLogId ?? "");
  const [discarding, setDiscarding] = useState(false);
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
  const view = detail ? buildExtractionView(detail) : null;
  const flagged = view ? view.missingCount + view.ambiguousCount : 0;

  return (
    <AppFrame title="추출 결과 확인" onBack={back}>
      {document.isPending ? (
        <ListState state="loading" />
      ) : document.isError && isForbidden(document.error) ? (
        <ForbiddenNotice onHome={() => navigate(ROUTES.careWorkerHome)} />
      ) : document.isError || !detail ? (
        <ListState state="error" onRetry={() => void document.refetch()} />
      ) : detail.status === "FAILED" ? (
        <>
          <section className="cn-formcard cn-msg" aria-label="추출 상태">
            <p className="cn-msg-title bad">자동 추출에 실패했습니다. 직접 입력해 주세요</p>
            {detail.failReason ? <p className="cn-msg-sub">{detail.failReason}</p> : null}
          </section>
          <details className="cn-formcard cn-raw" open>
            <summary>원문 텍스트</summary>
            <pre>{detail.extractedText ?? "읽은 글자가 없습니다."}</pre>
          </details>
          <ActionBar label="추출 결과">
            <Button block onClick={() => navigate(ROUTES.newVisitLog)}>
              직접 입력
            </Button>
          </ActionBar>
        </>
      ) : detail.status !== "EXTRACTED" || view === null || detail.visitLogId === null ? (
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
        <>
          {view.isRecipientCodeMismatch ? (
            <div className="cn-banner cn-tone-danger" role="alert">
              <b>문서의 대상자 번호가 선택한 대상자와 다릅니다.</b>
              대상자를 다시 확인해 주세요.
            </div>
          ) : null}
          <div className={flagged > 0 ? "cn-banner cn-tone-warning" : "cn-banner cn-tone-success"}>
            <b>{`누락 ${view.missingCount}개, 확인 필요 ${view.ambiguousCount}개`}</b>
            {flagged > 0 ? "PDF에서 읽은 값입니다. 표시된 항목을 확인해 주세요." : "PDF에서 읽은 값입니다. 확인하고 확인 완료를 눌러 주세요."}
          </div>
          <section className="cn-formcard" aria-label="읽은 값">
            <h2>읽은 값</h2>
            {view.rows.map((row) => (
              <Row key={row.field} row={row} />
            ))}
          </section>
          <details className="cn-formcard cn-raw">
            <summary>원문 텍스트 보기</summary>
            <pre>{detail.extractedText ?? "읽은 글자가 없습니다."}</pre>
          </details>
          {confirm.isSuccess ? (
            <>
              <Alert tone="success">확정했습니다.</Alert>
              <Button block variant="secondary" onClick={() => navigate(ROUTES.careWorkerHome)}>
                홈으로
              </Button>
            </>
          ) : (
            <>
              <button type="button" className="cn-textbtn subtle" disabled={discard.isPending} onClick={() => setDiscarding(true)}>
                추출 결과 버리기
              </button>
              {confirm.isError ? (
                <Alert tone="danger" title="확정하지 못했습니다">
                  {confirm.error instanceof Error ? confirm.error.message : "다시 시도해 주세요."}
                </Alert>
              ) : null}
              {discard.isError ? (
                <Alert tone="danger" title="버리지 못했습니다">
                  {discard.error instanceof Error ? discard.error.message : "다시 시도해 주세요."}
                </Alert>
              ) : null}
              <ActionBar
                label="추출 결과"
                note={view.canConfirm ? undefined : `필수 항목이 비어 있어 확인 완료할 수 없습니다: ${view.blockingLabels.join(", ")}`}
              >
                <Button block disabled={!view.canConfirm || confirm.isPending} onClick={() => confirm.mutate(detail.visitLogId!)}>
                  {confirm.isPending ? "확정하는 중입니다" : "확인 완료"}
                </Button>
              </ActionBar>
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
          )}
        </>
      )}
    </AppFrame>
  );
}
