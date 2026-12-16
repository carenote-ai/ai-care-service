import { Alert, Badge, Button, Card, ForbiddenNotice, ListState, formatKstDate } from "@ai-care/ui";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ApiError, isForbidden, type ReportDetail } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { RejectionNotice } from "../../features/reports/RejectionNotice.js";
import { useRegenerateReport, useReport } from "../../features/reports/queries.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";
import type { SupplementListLocationState } from "../ST-070_SupplementList/index.js";

/** ST-071 보완 요청 상세(명세 05장, 04 F-RPT-06): 반려 사유와 누락 항목, 그 날짜의 안부확인으로 가는 버튼, "보완 완료". */
export function SupplementDetail() {
  const { reportId = "" } = useParams();
  return <SupplementDetailBody key={reportId} reportId={reportId} />;
}

function SupplementDetailBody({ reportId }: { reportId: string }) {
  const navigate = useNavigate();
  const { me } = useSession();
  const report = useReport(reportId);
  const data = report.data;

  return (
    <AppShell title="보완 요청" onBack={() => navigate(ROUTES.supplements)}>
      {report.isPending ? (
        <ListState state="loading" />
      ) : report.isError && !data ? (
        isForbidden(report.error) ? (
          <ForbiddenNotice onHome={() => navigate((me ? homeFor(me.role) : null) ?? ROUTES.start)} />
        ) : (
          <ListState state="error" onRetry={() => void report.refetch()} />
        )
      ) : data ? (
        <Content report={data} />
      ) : null}
    </AppShell>
  );
}

function Content({ report }: { report: ReportDetail }) {
  const navigate = useNavigate();
  const regenerate = useRegenerateReport(report.id);
  const [failure, setFailure] = useState<string | null>(null);
  const logs = report.evidence?.visitLogs ?? [];

  const submit = () => {
    setFailure(null);
    regenerate.mutate(undefined, {
      onSuccess: () => navigate(ROUTES.supplements, { state: { done: true } satisfies SupplementListLocationState }),
      onError: (error) => setFailure(error instanceof ApiError ? error.message : "잠시 뒤 다시 시도해 주세요."),
    });
  };

  return (
    <>
      <section className="flex flex-wrap items-center gap-2" aria-label="보고서 요약">
        <strong>{report.recipient.name}</strong>
        <span className="text-meta text-fg-subtle">{formatKstDate(report.reportDate ?? report.createdAt)}</span>
        {report.status === "GENERATING" ? <Badge tone="information">다시 생성 중</Badge> : null}
      </section>
      {failure ? (
        <Alert tone="danger" title="보완 완료를 보내지 못했습니다">
          {failure}
        </Alert>
      ) : null}
      {report.rejection ? <RejectionNotice rejection={report.rejection} /> : <Alert tone="info">보완할 것이 없는 보고서입니다.</Alert>}
      {report.status === "REJECTED" ? (
        <>
          <Card title="그날의 안부확인" titleAs="h2">
            {logs.length === 0 ? (
              <p>그날의 안부확인 기록이 없습니다.</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {logs.map((log) => (
                  <li key={log.visitLogId}>
                    <Link className="underline" to={ROUTES.editVisitLog(log.visitLogId)}>
                      {log.careWorkerName} · {log.startTime ?? "?"} 기록 수정
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <Button block variant="secondary" onClick={() => navigate(`${ROUTES.newVisitLog}?recipientId=${report.recipient.id}`)}>
            새로 입력
          </Button>
          <Button block variant="primary" disabled={regenerate.isPending} onClick={submit}>
            보완 완료(다시 생성 요청)
          </Button>
        </>
      ) : null}
    </>
  );
}
