import { ActionBar, Alert, AppFrame, Button, ForbiddenNotice, ListState } from "@ai-care/ui";
import { useNavigate, useParams } from "react-router-dom";
import { isInaccessible } from "../../api/index.js";
import { GuardianDailyView, GuardianIncidentView } from "../../features/reports/GuardianCopy.js";
import { useChatScope, useReportChat } from "../../features/reportChat/context.js";
import { useGuardianReport } from "../../features/reports/guardianQueries.js";
import { ROUTES } from "../../routes.js";
import { useSession } from "../../session/SessionProvider.js";
import { roleHome } from "../../session/destination.js";

/** GD-031 보고서 보기(명세 05장, 04 F-RPT-09): 보호자용 전달본. 아래 질문 버튼이 탭과 겹치지 않게 메뉴 없는 틀을 씁니다. */
export function GuardianReportView() {
  const navigate = useNavigate();
  const { me } = useSession();
  const { reportId = "" } = useParams();
  const report = useGuardianReport(reportId);
  const data = report.data;
  const chat = useReportChat();
  useChatScope({ reportId: data?.id, reportDate: data?.date, hideButton: true });

  return (
    <AppFrame title={`${data?.isTest ? "[테스트] " : ""}보고서 보기`} onBack={() => navigate(ROUTES.guardianReports)}>
      {report.isError && isInaccessible(report.error) ? (
        <ForbiddenNotice onHome={() => navigate(roleHome(me?.role))} />
      ) : report.isError && !data ? (
        <ListState state="error" onRetry={() => void report.refetch()} />
      ) : !data ? (
        <ListState state="loading" />
      ) : (
        <>
          {data.isTest ? <Alert tone="info">[테스트] 시험용 보고서입니다.</Alert> : null}
          {data.type === "DAILY" ? <GuardianDailyView copy={data.copy} /> : <GuardianIncidentView copy={data.copy} />}
          <ActionBar label="보고서 질문">
            <Button onClick={() => chat?.open()}>이 보고서에 질문</Button>
          </ActionBar>
        </>
      )}
    </AppFrame>
  );
}
