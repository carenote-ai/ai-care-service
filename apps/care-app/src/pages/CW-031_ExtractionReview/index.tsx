import { Alert, Badge, Button, Card, ForbiddenNotice, ListState } from "@ai-care/ui";
import { useParams, useNavigate, Link } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { useConfirmVisitLog, useDocument } from "../../features/documents/queries.js";
import { buildExtractionView, type ReviewRow } from "../../features/documents/view.js";
import { ROUTES } from "../../routes.js";

function Row({ row }: { row: ReviewRow }) {
  return (
    <li className="flex flex-col gap-1 border-b border-divider py-3" data-field={row.field}>
      <div className="flex items-center justify-between gap-3">
        <span className="text-meta text-fg-subtle">{row.label}</span>
        <span className="font-bold text-fg-strong">{row.value ?? "—"}</span>
      </div>
      {row.isMissing ? <Badge tone="danger">원문에 없음</Badge> : null}
      {row.evidence !== null ? <Badge tone="warning">{`확인 필요: ${row.evidence}`}</Badge> : null}
    </li>
  );
}

/** CW-031 추출 결과 확인. 추출값을 항목 이름·값으로 보이고 "확인 완료"로 확정합니다(명세 05장 CW-031, 중간발표 범위는 읽기만). */
export function ExtractionReview() {
  const { documentId } = useParams<{ documentId: string }>();
  const navigate = useNavigate();
  const document = useDocument(documentId);
  const confirm = useConfirmVisitLog();
  const back = () => navigate(ROUTES.pdfUpload);

  if (documentId === undefined) {
    return (
      <AppShell title="추출 결과 확인" onBack={() => navigate(ROUTES.careWorkerHome)}>
        <ListState
          state="empty"
          emptyMessage="확인할 추출 결과를 고르지 않았습니다. PDF를 올리면 결과를 볼 수 있습니다."
          emptyAction={
            <Button variant="secondary" onClick={back}>
              PDF 올리기
            </Button>
          }
        />
      </AppShell>
    );
  }

  const detail = document.data;
  const view = detail ? buildExtractionView(detail) : null;

  return (
    <AppShell title="추출 결과 확인" onBack={back}>
      {document.isPending ? (
        <ListState state="loading" />
      ) : document.isError && isForbidden(document.error) ? (
        <ForbiddenNotice onHome={() => navigate(ROUTES.careWorkerHome)} />
      ) : document.isError || !detail ? (
        <ListState state="error" onRetry={() => void document.refetch()} />
      ) : detail.status === "FAILED" ? (
        <>
          <Alert tone="danger" title="자동 추출에 실패했습니다. 직접 입력해 주세요">
            {detail.failReason}
          </Alert>
          <Card title="원문 텍스트">
            <pre className="whitespace-pre-wrap text-meta">{detail.extractedText ?? "읽은 글자가 없습니다."}</pre>
          </Card>
          <Button block onClick={() => navigate(ROUTES.newVisitLog)}>
            직접 입력
          </Button>
        </>
      ) : detail.status !== "EXTRACTED" || view === null || detail.visitLogId === null ? (
        <>
          <Alert tone="info">내용을 읽는 중입니다. 잠시 뒤 "다시 확인"을 눌러 주세요.</Alert>
          <Button block variant="secondary" disabled={document.isFetching} onClick={() => void document.refetch()}>
            다시 확인
          </Button>
        </>
      ) : (
        <>
          {view.isRecipientCodeMismatch ? (
            <Alert tone="warning">문서의 대상자 번호가 선택한 대상자와 다릅니다.</Alert>
          ) : null}
          <Alert tone={view.missingCount + view.ambiguousCount > 0 ? "warning" : "success"}>
            {`누락 ${view.missingCount}개, 확인 필요 ${view.ambiguousCount}개`}
          </Alert>
          <Card title="추출한 내용">
            <ul className="flex flex-col">
              {view.rows.map((row) => (
                <Row key={row.field} row={row} />
              ))}
            </ul>
          </Card>
          <Card title="원문 텍스트">
            <details>
              <summary>원문 텍스트 보기</summary>
              <pre className="whitespace-pre-wrap text-meta">{detail.extractedText ?? "읽은 글자가 없습니다."}</pre>
            </details>
          </Card>
          {confirm.isSuccess ? (
            <>
              <Alert tone="success">확정했습니다.</Alert>
              <Link className="text-fg-primary underline" to={ROUTES.careWorkerHome}>
                홈으로
              </Link>
            </>
          ) : (
            <>
              {confirm.isError ? (
                <Alert tone="danger" title="확정하지 못했습니다">
                  {confirm.error instanceof Error ? confirm.error.message : "다시 시도해 주세요."}
                </Alert>
              ) : null}
              {!view.canConfirm ? (
                <Alert tone="danger">{`필수 항목이 비어 있어 확인 완료할 수 없습니다: ${view.blockingLabels.join(", ")}`}</Alert>
              ) : null}
              <Button block disabled={!view.canConfirm || confirm.isPending} onClick={() => confirm.mutate(detail.visitLogId!)}>
                {confirm.isPending ? "확정하는 중입니다" : "확인 완료"}
              </Button>
            </>
          )}
        </>
      )}
    </AppShell>
  );
}
