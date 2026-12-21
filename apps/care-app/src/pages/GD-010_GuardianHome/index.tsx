import type { GuardianRecipientListItem } from "@ai-care/contracts";
import { Alert, Badge, Button, Card, ForbiddenNotice, formatKstDate, Icon, IconRow, ListState, PersonRow } from "@ai-care/ui";
import { useNavigate } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AlertSettingsBanner } from "../../components/AlertSettingsBanner.js";
import { ReportChatEntry } from "../../features/reportChat/ReportChatEntry.js";
import { AppShell } from "../../components/AppShell.js";
import { useGuardianRecipients } from "../../features/home/queries.js";
import { useRecentGuardianReports } from "../../features/reports/guardianQueries.js";
import { GuardianReportRows } from "../../features/reports/GuardianReportRows.js";
import { ROUTES } from "../../routes.js";
import { useSession } from "../../session/SessionProvider.js";
import { roleHome } from "../../session/destination.js";

/** 어르신마다 기관이 같으면 한 번만 보이도록 이름·번호가 같은 기관을 합칩니다. */
function distinctAgencies(items: readonly GuardianRecipientListItem[]): GuardianRecipientListItem["agency"][] {
  const seen = new Map<string, GuardianRecipientListItem["agency"]>();
  for (const { agency } of items) seen.set(`${agency.name}\n${agency.phone}`, agency);
  return [...seen.values()];
}

/** 홈에 보이는 최근 보고서 수(명세 05장 `GD-010` 요소 3). */
const RECENT_REPORT_COUNT = 3;

/** 보고서를 못 받아도 어르신 카드와 119 안내는 그대로 보이도록 이 칸만 따로 상태를 그립니다. */
function RecentReports() {
  const recent = useRecentGuardianReports(RECENT_REPORT_COUNT);
  if (recent.isPending) return <ListState state="loading" />;
  if (recent.isError && !recent.data) return <ListState state="error" onRetry={() => void recent.refetch()} />;
  if (recent.data.length === 0) return <p className="text-fg-subtle">아직 전달받은 보고서가 없습니다.</p>;
  return <GuardianReportRows items={recent.data} compact />;
}

/**
 * GD-010 보호자 홈. 연결된 어르신 카드, 진행 중 사건 안내와 119 안내, 최근 보고서 칸, 기관 연락처 (명세 05장 `GD-010`, F-MON-03).
 * 사건 안내의 "상황 보기"는 `GD-020`으로 갑니다. 연결된 어르신이 없으면 빈 상태에 `GD-040` 어르신 추가 버튼을 둡니다(#1002).
 */
export function GuardianHome() {
  const navigate = useNavigate();
  const { me } = useSession();
  const recipients = useGuardianRecipients();
  const items = recipients.data ?? [];
  const needsCheck = items.filter((item) => item.activeIncident !== null);

  return (
    <AppShell title="보호자 홈">
      <AlertSettingsBanner />
      {recipients.isPending ? (
        <ListState state="loading" />
      ) : recipients.isError && isForbidden(recipients.error) ? (
        <ForbiddenNotice onHome={() => navigate(roleHome(me?.role))} />
      ) : recipients.isError ? (
        <ListState state="error" onRetry={() => void recipients.refetch()} />
      ) : items.length === 0 ? (
        <ListState
          state="empty"
          emptyMessage="연결된 어르신이 없습니다."
          emptyAction={
            <Button variant="secondary" size="medium" onClick={() => navigate(ROUTES.guardianLink)}>
              어르신 추가
            </Button>
          }
        />
      ) : (
        <>
          {needsCheck.length > 0 ? (
            <Alert tone="danger" title="확인이 필요합니다">
              <p>{needsCheck.map((item) => item.name).join(", ")} 님의 상태를 확인하고 있습니다.</p>
              <p className="text-big font-bold">응급 시 직접 119에 신고하세요</p>
              <div className="flex flex-col gap-2">
              {needsCheck.map((item) => (
                <Button key={item.id} block variant="danger" onClick={() => navigate(ROUTES.guardianIncident(item.activeIncident!.id))}>
                  {needsCheck.length > 1 ? `${item.name} 님 상황 보기` : "상황 보기"}
                </Button>
              ))}
              </div>
            </Alert>
          ) : null}

          {items.map((item) => (
            <Card key={item.id}>
              <ul>
                <PersonRow
                  name={
                    <span>
                      <h2 className="inline">{item.name}</h2> <small>님</small>
                    </span>
                  }
                  badge={
                    <Badge tone={item.condition === "CHECK_NEEDED" ? "danger" : "information"}>
                      {item.condition === "CHECK_NEEDED" ? "확인 필요" : "정상"}
                    </Badge>
                  }
                  sub={item.lastReportDeliveredAt ? `최근 보고서 ${formatKstDate(item.lastReportDeliveredAt)}` : "아직 받은 보고서가 없습니다"}
                  action={
                    item.phone ? (
                      <a className="cn-circle call" href={`tel:${item.phone}`} aria-label={`${item.name} 님께 전화 걸기`}>
                        <Icon name="call" />
                      </a>
                    ) : null
                  }
                />
              </ul>
            </Card>
          ))}

          <Card title="최근 보고서" titleAs="h2">
            <RecentReports />
          </Card>

          <Card title="기관 연락처" titleAs="h2">
            <ul className="flex flex-col gap-3">
              {distinctAgencies(items).map((agency) => (
                <li key={`${agency.name}${agency.phone}`}>
                  <a className="block no-underline" href={`tel:${agency.phone}`} aria-label={`${agency.name} ${agency.phone} 전화 걸기`}>
                    <IconRow title={agency.name} sub={agency.phone} trailing="call" />
                  </a>
                </li>
              ))}
            </ul>
          </Card>

          <ReportChatEntry />
        </>
      )}
    </AppShell>
  );
}
