import { INCIDENT_SUPPLEMENT_TEXT_MAX, type IncidentReportContent, type IncidentReportSupplement } from "@ai-care/contracts";
import { Alert, Badge, Button, Card, ForbiddenNotice, ListState, TextArea, formatKstDate } from "@ai-care/ui";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ApiError, isInaccessible, type ReportDetail } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { IncidentTimeline } from "../../features/incident/IncidentTimeline.js";
import { RejectionNotice } from "../../features/reports/RejectionNotice.js";
import { useRegenerateReport, useReport } from "../../features/reports/queries.js";
import { hhmm } from "../../features/visitLogList/view.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";
import type { SupplementListLocationState } from "../ST-070_SupplementList/index.js";

/**
 * ST-071 보완 요청 상세(명세 05장, 04 F-RPT-06): 반려 사유와 누락 항목, 그 날짜의 안부확인으로 가는 버튼, "보완 완료".
 * 사건 보고서 형태(`P1`, #178): 반려 사유, 타임라인 메모 추가, 담당자 입력 칸(원인, 이송 병원, 보호자 연락 결과, 향후 계획).
 * 조치한 담당자가 사회복지사일 수 있어 담당자 공통 화면입니다. 조치한 담당자가 아니면 서버가 403으로 막습니다.
 */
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
        isInaccessible(report.error) ? (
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

  const submit = (supplement?: IncidentReportSupplement) => {
    setFailure(null);
    regenerate.mutate(supplement, {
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
      {report.status === "REJECTED" && report.type === "INCIDENT" ? (
        <IncidentSupplementForm report={report} isPending={regenerate.isPending} onSubmit={submit} />
      ) : report.status === "REJECTED" ? (
        <>
          <Card title="그날의 안부확인" titleAs="h2">
            {logs.length === 0 ? (
              <p>그날의 안부확인 기록이 없습니다.</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {logs.map((log) => (
                  <li key={log.visitLogId}>
                    <Link className="underline" to={ROUTES.editVisitLog(log.visitLogId)}>
                      {log.careWorkerName} · {log.startTime ? hhmm(log.startTime) : "?"} 기록 수정
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <Button block variant="secondary" onClick={() => navigate(`${ROUTES.newVisitLog}?recipientId=${report.recipient.id}`)}>
            새로 입력
          </Button>
          <Button block variant="primary" disabled={regenerate.isPending} onClick={() => submit()}>
            보완 완료(다시 생성 요청)
          </Button>
        </>
      ) : null}
    </>
  );
}

/** 담당자 입력 칸 4개(05장 `ST-071` 사건 보고서 형태, 04 F-RPT-06 끝). */
const SUPPLEMENT_FIELDS = [
  { key: "cause", label: "원인" },
  { key: "hospital", label: "이송 병원" },
  { key: "guardianContactResult", label: "보호자 연락 결과" },
  { key: "plan", label: "향후 계획" },
] as const satisfies ReadonlyArray<{ key: keyof IncidentReportSupplement; label: string }>;

type SupplementKey = (typeof SUPPLEMENT_FIELDS)[number]["key"];

/** 지난 판의 값으로 칸을 채웁니다. 향후 계획은 담당자가 쓴 것(`INPUT`)만 가져오고 AI 문장은 가져오지 않습니다. */
function initialValues(content: IncidentReportContent | null): Record<SupplementKey, string> {
  const accident = content?.accident;
  return {
    cause: accident?.cause ?? "",
    hospital: accident?.hospital ?? "",
    guardianContactResult: accident?.guardianContactResult ?? "",
    plan: accident?.plan?.source === "INPUT" ? accident.plan.text : "",
  };
}

/** 사건 보고서 보완: 타임라인 메모를 더하고 입력 칸을 채운 뒤 "보완 완료". 비운 칸은 보내지 않습니다(모두 선택). */
function IncidentSupplementForm({ report, isPending, onSubmit }: { report: ReportDetail; isPending: boolean; onSubmit: (supplement: IncidentReportSupplement) => void }) {
  const [values, setValues] = useState(() => initialValues(report.content as IncidentReportContent | null));
  const submit = () => {
    const supplement: IncidentReportSupplement = {};
    for (const { key } of SUPPLEMENT_FIELDS) {
      const text = values[key].trim();
      if (text !== "") supplement[key] = text;
    }
    onSubmit(supplement);
  };
  return (
    <>
      {report.incidentId ? (
        <Card title="사건 타임라인" titleAs="h2">
          <IncidentTimeline incidentId={report.incidentId} canAddNote />
        </Card>
      ) : null}
      <Card title="담당자 입력" titleAs="h2">
        <div className="flex flex-col gap-3">
          {SUPPLEMENT_FIELDS.map(({ key, label }) => (
            <TextArea key={key} label={label} value={values[key]} onChange={(text) => setValues((prev) => ({ ...prev, [key]: text }))} maxLength={INCIDENT_SUPPLEMENT_TEXT_MAX} rows={2} />
          ))}
        </div>
      </Card>
      <Button block variant="primary" disabled={isPending} onClick={submit}>
        보완 완료(다시 생성 요청)
      </Button>
    </>
  );
}
