import type { GuardianIncidentDetail, IncidentType, RecordableActionType } from "@ai-care/contracts";
import { Alert, Badge, Button, Card, ForbiddenNotice, ListState, StepList, formatKstTime, type StepListItem } from "@ai-care/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { ApiError, isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { incidentQueryKey, useReadReport } from "../../features/incident/queries.js";
import { useNowMs } from "../../features/incident/useNowMs.js";
import { LiveSkeletonView } from "../../features/live/LiveSkeletonView.js";
import { LiveTimePanel } from "../../features/live/LiveTimePanel.js";
import { useGuardianLive } from "../../features/live/queries.js";
import { ROUTES } from "../../routes.js";
import { roleHome } from "../../session/destination.js";
import { useServices, useSession } from "../../session/SessionProvider.js";

/** 상황 문구. 낙상 문구는 명세 05장 `GD-020`, 나머지 종류는 같은 모양입니다. */
const SITUATION: Record<IncidentType, [ongoing: string, past: string]> = {
  FALL: ["낙상이 의심됩니다", "낙상이 의심되었습니다"],
  HELP_REQUEST: ["도움 요청이 있습니다", "도움 요청이 있었습니다"],
  LYING_LONG: ["오래 누워 계신 것으로 보입니다", "오래 누워 계신 것으로 보였습니다"],
};

const ACTION_LABEL: Record<RecordableActionType, string> = { ON_SITE: "현장 대응", FALSE_ALARM: "오탐", CALL_119: "119 신고" };

/** 담당자 대응 현황 단계(명세 05장 `GD-020` 요소 3). 서버가 시각을 주는 것은 조치뿐입니다. */
function steps({ staff, isNoResponse, emergencyCall, isClosed }: GuardianIncidentDetail): StepListItem[] {
  const list: StepListItem[] = [{ text: "담당자에게 알렸습니다", state: "done" }];
  if (!staff.isNotified) list[0] = { text: "담당자에게 알리고 있습니다", state: "current" };
  if (staff.isAcknowledged) list.push({ text: "담당자가 확인했습니다", state: "done" });
  if (staff.action) {
    list.push({ text: `조치: ${ACTION_LABEL[staff.action.actionType]}`, time: formatKstTime(staff.action.actedAt), state: "done" });
  }
  if (isNoResponse) list.push({ text: "담당자가 응답하지 않습니다. 직접 확인하거나 119에 신고해 주세요", state: "warning" });
  if (emergencyCall?.result === "ACCEPTED") list.push({ text: "119에 신고했습니다(모의)", state: "done" });
  if (emergencyCall?.result === "FAILED") list.push({ text: "119 신고가 접수되지 않았습니다. 직접 119에 전화해 주세요", state: "warning" });
  if (!isClosed && !isNoResponse && !staff.action) {
    if (!staff.isAcknowledged) list.push({ text: "담당자가 확인합니다", state: "todo" });
    list.push({ text: "조치", state: "todo" });
  }
  return list;
}

function notificationIdFrom(state: unknown): string | null {
  const value = (state as { notificationId?: unknown } | null)?.notificationId;
  return typeof value === "string" && value !== "" ? value : null;
}

/** `INCIDENT_UPDATED`를 받거나 화면으로 돌아오면 다시 받습니다. */
function useGuardianIncident(incidentId: string) {
  const { api, realtime } = useServices();
  const { me } = useSession();
  const queryClient = useQueryClient();
  const accountId = me?.id ?? "";
  const query = useQuery({
    queryKey: [...incidentQueryKey(accountId, incidentId), "guardian"],
    queryFn: () => api.getGuardianIncident(incidentId),
    enabled: accountId !== "" && incidentId !== "",
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    gcTime: 0,
  });
  useEffect(
    () =>
      realtime.subscribe((update) => {
        if (update.incidentId === incidentId) void queryClient.invalidateQueries({ queryKey: incidentQueryKey(accountId, incidentId) });
      }),
    [realtime, queryClient, accountId, incidentId],
  );
  return query;
}

/**
 * GD-020 보호자 사건 공유(명세 05장, F-ESC-01). 상황 문구, 119 안내, 담당자 대응 현황, 종료 안내를 보입니다.
 * 조치 버튼, 의심 점수, 감지 근거, 주소, 직전 10초 재생은 두지 않습니다. 실시간 보기(`P1`)는 남은 열람 시간(연장 버튼 없음, #183)과 스켈레톤 보기(#184)가 있고, 영상은 #185가 더합니다.
 */
export function GuardianIncident() {
  const navigate = useNavigate();
  const session = useSession();
  const location = useLocation();
  const { incidentId = "" } = useParams();
  const query = useGuardianIncident(incidentId);
  const data = query.data;
  useReadReport(notificationIdFrom(location.state), data !== undefined);
  const nowMs = useNowMs(data !== undefined && !data.isClosed);
  const live = useGuardianLive(incidentId, data?.isClosed === true, nowMs);
  const onHome = () => navigate(roleHome(session.me?.role));
  const type = data?.type ?? "FALL";

  return (
    <AppShell title={data?.type === "HELP_REQUEST" ? "도움 요청" : data?.type === "LYING_LONG" ? "장시간 누움" : "낙상 의심"} onBack={onHome}>
      {query.isError && isForbidden(query.error) ? (
        <ForbiddenNotice onHome={onHome} />
      ) : query.isError && query.error instanceof ApiError && query.error.status === 404 ? (
        <Alert tone="warning">사건을 찾을 수 없습니다</Alert>
      ) : query.isError && !data ? (
        <ListState state="error" onRetry={() => void query.refetch()} />
      ) : !data ? (
        <ListState state="loading" />
      ) : (
        <>
          {query.isError ? <Alert tone="warning">최신 상태를 불러오지 못했습니다. 마지막으로 받은 내용을 보여 줍니다.</Alert> : null}
          {data.isTest ? (
            <Badge tone="gray" size="large">
              테스트
            </Badge>
          ) : null}
          {data.isClosed ? (
            <Card title={data.isFalseAlarm ? "확인 결과 이상이 없었습니다" : "상황이 종료되었습니다"} titleAs="h2">
              {data.staff.action && !data.isFalseAlarm ? <p>조치 결과: {ACTION_LABEL[data.staff.action.actionType]}</p> : null}
              <p className="text-fg-subtle">보고서가 준비되면 알려 드립니다.</p>
            </Card>
          ) : null}
          <Card>
            <p className="text-big font-bold text-fg-strong">
              {data.recipient.name} 님 댁에서 {formatKstTime(data.detectedAt)}에 {SITUATION[type][data.isClosed ? 1 : 0]}.
            </p>
          </Card>
          <Alert tone={data.isClosed ? "info" : "danger"}>
            <p className="text-big font-bold">응급 시 직접 119에 신고하세요.</p>
          </Alert>
          <Card title="담당자 대응 현황" titleAs="h2">
            <StepList label="담당자 대응 현황" items={steps(data)} />
          </Card>
          {/* 끝난 사건은 보던 중이었을 때만 닫힌 이유를 보입니다. */}
          {data.isClosed && live.state === null ? null : (
            <LiveTimePanel title="실시간 보기" state={live.state} notice={live.notice}>
              {live.canStart || live.isStarting ? (
                <Button variant="secondary" size="medium" onClick={live.start} disabled={live.isStarting}>
                  실시간 보기
                </Button>
              ) : null}
              {live.state?.kind === "OPEN" ? (
                <LiveSkeletonView incidentId={incidentId} wsTicket={live.wsTicket} renewTicket={live.renewTicket} nowMs={nowMs} videoAccess={live.token?.video ?? null} />
              ) : null}
            </LiveTimePanel>
          )}
        </>
      )}
    </AppShell>
  );
}
