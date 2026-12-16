import { Alert, ForbiddenNotice, ListState } from "@ai-care/ui";
import { useNavigate, useParams } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { GuardianDailyView, GuardianIncidentView } from "../../features/reports/GuardianCopy.js";
import { useGuardianReport } from "../../features/reports/guardianQueries.js";
import { ROUTES } from "../../routes.js";

/** GD-031 보고서 보기(명세 05장, 04 F-RPT-09): 보호자용 전달본. */
export function GuardianReportView() {
  const navigate = useNavigate();
  const { reportId = "" } = useParams();
  const report = useGuardianReport(reportId);
  const data = report.data;

  return (
    <AppShell title={`${data?.isTest ? "[테스트] " : ""}보고서 보기`} onBack={() => navigate(ROUTES.guardianReports)}>
      {report.isError && isForbidden(report.error) ? (
        <ForbiddenNotice onHome={() => navigate(ROUTES.guardianHome)} />
      ) : report.isError && !data ? (
        <ListState state="error" onRetry={() => void report.refetch()} />
      ) : !data ? (
        <ListState state="loading" />
      ) : (
        <>
          {data.isTest ? <Alert tone="info">[테스트] 시험용 보고서입니다.</Alert> : null}
          {data.type === "DAILY" ? <GuardianDailyView copy={data.copy} /> : <GuardianIncidentView copy={data.copy} />}
        </>
      )}
    </AppShell>
  );
}
